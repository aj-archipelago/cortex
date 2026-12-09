import { DefaultAzureCredential, ManagedIdentityCredential } from '@azure/identity';

const DEFAULT_AZURE_FOUNDRY_SCOPE = 'https://ai.azure.com/.default';
export const AZURE_COGNITIVE_SERVICES_SCOPE = 'https://cognitiveservices.azure.com/.default';

class AzureAuthTokenHelper {
  constructor(config = {}, { credential } = {}) {
    this.scope = config.azureFoundryScope || DEFAULT_AZURE_FOUNDRY_SCOPE;
    this.credential = credential || (process.env.WEBSITE_INSTANCE_ID
      ? new ManagedIdentityCredential()
      : new DefaultAzureCredential());
  }

  getTokenCredential() {
    return this.credential;
  }

  async getAccessToken(scope = this.scope, options) {
    try {
      const accessToken = await this.credential.getToken(scope, options);
      if (!accessToken?.token) {
        throw new Error('Azure credential returned no access token');
      }
      return accessToken.token;
    } catch (error) {
      throw new Error(`Failed to acquire Azure token: ${error.message}`);
    }
  }
}

export async function applyEndpointAuth(endpoint, headers = {}, { azureAuthTokenHelper, signal } = {}) {
  if (endpoint?.auth?.type !== 'azure-entra') {
    return headers;
  }

  if (!azureAuthTokenHelper) {
    throw new Error('azureAuthTokenHelper is not configured for azure-entra endpoint');
  }

  const scope = endpoint.auth.scope || AZURE_COGNITIVE_SERVICES_SCOPE;
  const token = await azureAuthTokenHelper.getAccessToken(scope, signal ? { abortSignal: signal } : undefined);
  const nextHeaders = { ...(headers || {}) };
  for (const key of Object.keys(nextHeaders)) {
    const lower = key.toLowerCase();
    if (lower === 'api-key' || lower === 'authorization') {
      delete nextHeaders[key];
    }
  }
  nextHeaders.Authorization = `Bearer ${token}`;
  return nextHeaders;
}

export default AzureAuthTokenHelper;
