import test from 'ava';
import AzureAuthTokenHelper, {
  AZURE_COGNITIVE_SERVICES_SCOPE,
  applyEndpointAuth,
} from '../../../lib/azureAuthTokenHelper.js';

test.serial('uses managed identity exclusively in Azure App Service', (t) => {
  const previousInstanceId = process.env.WEBSITE_INSTANCE_ID;
  const previousClientId = process.env.AZURE_CLIENT_ID;
  const previousTenantId = process.env.AZURE_TENANT_ID;
  const previousClientSecret = process.env.AZURE_CLIENT_SECRET;
  process.env.WEBSITE_INSTANCE_ID = 'test-instance';
  process.env.AZURE_CLIENT_ID = 'must-not-be-used';
  process.env.AZURE_TENANT_ID = 'must-not-be-used';
  process.env.AZURE_CLIENT_SECRET = 'must-not-be-used';

  try {
    const helper = new AzureAuthTokenHelper({});
    t.is(helper.getTokenCredential().constructor.name, 'ManagedIdentityCredential');
  } finally {
    if (previousInstanceId === undefined) {
      delete process.env.WEBSITE_INSTANCE_ID;
    } else {
      process.env.WEBSITE_INSTANCE_ID = previousInstanceId;
    }
    for (const [name, value] of [
      ['AZURE_CLIENT_ID', previousClientId],
      ['AZURE_TENANT_ID', previousTenantId],
      ['AZURE_CLIENT_SECRET', previousClientSecret],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test.serial('uses the local Azure credential chain outside App Service', (t) => {
  const previousInstanceId = process.env.WEBSITE_INSTANCE_ID;
  delete process.env.WEBSITE_INSTANCE_ID;

  try {
    const helper = new AzureAuthTokenHelper({});
    t.is(helper.getTokenCredential().constructor.name, 'DefaultAzureCredential');
  } finally {
    if (previousInstanceId !== undefined) {
      process.env.WEBSITE_INSTANCE_ID = previousInstanceId;
    }
  }
});

test.serial('independent runtime config reads share the SDK credential and its cache', async (t) => {
  if (!process.env.OPENAI_API_KEY && !process.env.CORTEX_CONFIG_FILE) {
    process.env.OPENAI_API_KEY = 'offline-test-fixture';
    t.teardown(() => { delete process.env.OPENAI_API_KEY; });
  }
  const { config } = await import('../../../config.js');
  const first = config.get('azureAuthTokenHelper').getTokenCredential();
  const next = config.get('azureAuthTokenHelper').getTokenCredential();
  t.is(first, next);
});

test('uses one shared Azure token credential', async (t) => {
  let requestedScope;
  const credential = {
    getToken: async (scope) => {
      requestedScope = scope;
      return { token: 'managed-identity-token' };
    },
  };
  const helper = new AzureAuthTokenHelper({}, { credential });

  t.is(helper.getTokenCredential(), credential);
  t.is(await helper.getAccessToken(), 'managed-identity-token');
  t.is(requestedScope, 'https://ai.azure.com/.default');
});

test('supports an explicit Azure Foundry scope', async (t) => {
  let requestedScope;
  const credential = {
    getToken: async (scope) => {
      requestedScope = scope;
      return { token: 'test-token' };
    },
  };
  const helper = new AzureAuthTokenHelper(
    { azureFoundryScope: 'https://example.test/.default' },
    { credential },
  );

  t.is(await helper.getAccessToken(), 'test-token');
  t.is(requestedScope, 'https://example.test/.default');
});

test('reports credential-chain failures clearly', async (t) => {
  const credential = {
    getToken: async () => {
      throw new Error('managed identity unavailable');
    },
  };
  const helper = new AzureAuthTokenHelper({}, { credential });

  await t.throwsAsync(
    helper.getAccessToken(),
    { message: 'Failed to acquire Azure token: managed identity unavailable' },
  );
});

test('rejects an empty access-token response', async (t) => {
  const helper = new AzureAuthTokenHelper({}, {
    credential: { getToken: async () => null },
  });

  await t.throwsAsync(
    helper.getAccessToken(),
    { message: 'Failed to acquire Azure token: Azure credential returned no access token' },
  );
});

test('supports per-call scope override on getAccessToken', async (t) => {
  const seenScopes = [];
  const helper = new AzureAuthTokenHelper({}, {
    credential: {
      getToken: async (scope) => {
        seenScopes.push(scope);
        return { token: `token-for-${scope}` };
      },
    },
  });

  t.is(await helper.getAccessToken(), 'token-for-https://ai.azure.com/.default');
  t.is(await helper.getAccessToken(AZURE_COGNITIVE_SERVICES_SCOPE), `token-for-${AZURE_COGNITIVE_SERVICES_SCOPE}`);
  t.deepEqual(seenScopes, ['https://ai.azure.com/.default', AZURE_COGNITIVE_SERVICES_SCOPE]);
});

test('applyEndpointAuth is a no-op for non-azure-entra endpoints', async (t) => {
  const headers = { 'api-key': 'secret', 'Content-Type': 'application/json' };
  const result = await applyEndpointAuth({ url: 'https://example.test' }, headers);
  t.is(result, headers);
});

test('applyEndpointAuth injects Bearer token and strips api-key without mutating input', async (t) => {
  let requestedScope;
  const helper = new AzureAuthTokenHelper({}, {
    credential: {
      getToken: async (scope) => {
        requestedScope = scope;
        return { token: 'entra-bearer-token' };
      },
    },
  });
  const inputHeaders = {
    'api-key': 'stale-key',
    authorization: 'Bearer old',
    'Content-Type': 'application/json',
  };

  const result = await applyEndpointAuth(
    { auth: { type: 'azure-entra' } },
    inputHeaders,
    { azureAuthTokenHelper: helper },
  );

  t.is(requestedScope, AZURE_COGNITIVE_SERVICES_SCOPE);
  t.not(result, inputHeaders);
  t.is(inputHeaders['api-key'], 'stale-key');
  t.is(result['api-key'], undefined);
  t.is(result.authorization, undefined);
  t.is(result.Authorization, 'Bearer entra-bearer-token');
  t.is(result['Content-Type'], 'application/json');
});

test('applyEndpointAuth throws if azureAuthTokenHelper is missing', async (t) => {
  await t.throwsAsync(
    applyEndpointAuth({ auth: { type: 'azure-entra' } }, {}),
    { message: 'azureAuthTokenHelper is not configured for azure-entra endpoint' },
  );
});

test('CortexRequest does not spread azure-entra auth metadata into HTTP headers', async (t) => {
  const { default: CortexRequest } = await import('../../../lib/cortexRequest.js');
  const req = new CortexRequest({
    pathwayResolver: {
      model: {
        name: 'test-entra',
        endpoints: [{
          url: 'https://example.openai.azure.com/openai/v1/responses',
          headers: { 'Content-Type': 'application/json' },
          auth: { type: 'azure-entra', scope: AZURE_COGNITIVE_SERVICES_SCOPE },
        }],
      },
    },
  });
  t.is(req.headers.type, undefined);
  t.is(req.headers.scope, undefined);
  t.is(req.headers['Content-Type'], 'application/json');
});
