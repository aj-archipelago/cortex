import test from "ava";
import axios from "axios";
import { once } from "node:events";
import { ApolloServer } from "@apollo/server";
import express from "express";
import { buildModels, buildPathways, config } from "../../../config.js";
import AzureAuthTokenHelper from "../../../lib/azureAuthTokenHelper.js";
import { buildModelEndpoints, modelEndpoints } from "../../../lib/requestExecutor.js";
import { getResolvers } from "../../../server/graphql.js";
import { ModelExecutor } from "../../../server/modelExecutor.js";
import { registerGenericPathwayRoutes } from "../../../server/rest/genericPathwayRoute.js";
import { cancelLocalRequest } from "../../../server/requestCancellation.js";
import { requestState, retainRequest } from "../../../server/requestState.js";

const questions = {
  refund: { type: "noul", instructions: "Is this a refund?" },
  route: { type: "choice", instructions: "Choose a team", criteria: { billing: "Billing", support: "Support" } },
  urgency: { type: "score", instructions: "Rate urgency", criteria: ["Low", "High"] },
};
const answers = {
  refund: { type: "noul", noul: 0 },
  route: { type: "choice", choice: "billing" },
  urgency: { type: "score", score: 0.25 },
};
const state = { subject: "Refund request", product: { prototype: "Pro plan" } };

test.serial("registered Decision model forwards JSON state and preserves typed keyed answers", async (t) => {
  const originalPost = axios.post;
  const originalHelper = config.get("azureAuthTokenHelper");
  t.teardown(() => {
    axios.post = originalPost;
    config.set("azureAuthTokenHelper", originalHelper);
  });
  const scopes = [];
  let getToken = async (scope) => {
    scopes.push(scope);
    return { token: "fixture-entra-token" };
  };
  const helper = new AzureAuthTokenHelper({}, { credential: { getToken: (...args) => getToken(...args) } });
  config.set("azureAuthTokenHelper", { getAccessToken: helper.getAccessToken.bind(helper) });

  const calls = [];
  axios.post = async (url, body, options) => {
    calls.push({ url, body: JSON.parse(body), maxRedirects: options.maxRedirects, headers: options.headers });
    return { data: { answers } };
  };

  await buildPathways(config);
  buildModels(config);
  const originalModels = config.get("models");
  const originalDecisionModel = originalModels["ms-decision-1-1"];
  const { endpoints: _ignoredEndpoints, ...decisionBase } = originalDecisionModel;
  config.set("models", {
    ...originalModels,
    "ms-decision-1-1": {
      ...decisionBase,
      endpoints: [
        {
          name: "Microsoft Decision 1.1",
          url: "https://example-decision-resource.services.ai.azure.com/providers/microsoft/v1/systemone",
          headers: { "Content-Type": "application/json" },
          auth: { type: "azure-entra", scope: "https://cognitiveservices.azure.com/.default" },
          requestsPerSecond: 10,
        },
      ],
    },
  });
  t.teardown(() => {
    config.set("models", originalModels);
    buildModelEndpoints(config);
  });
  buildModelEndpoints(config);

  const name = "ms_decision";
  const definition = config.get("pathways")[name];
  const pathways = { [name]: definition };
  const schema = definition.typeDef(definition).gqlDefinition;
  const resolvers = getResolvers(config, pathways);
  const server = new ApolloServer({
    typeDefs: `type Query { health: Boolean } ${schema}`,
    resolvers: { Query: { [name]: resolvers.Query[name] } },
  });
  await server.start();
  t.teardown(() => server.stop());

  const parameters = { state: JSON.stringify(state), questions: JSON.stringify(questions) };
  async function decide(variables = parameters, extra = "") {
    const response = await server.executeOperation({
      query: `query Decide($state: String!, $questions: String!) {
        ms_decision(state: $state, questions: $questions${extra}) { result errors }
      }`,
      variables,
    });
    return response.body.singleResult;
  }

  const result = await decide();
  t.is(result.errors, undefined);
  t.deepEqual(result.data.ms_decision.errors, []);
  t.deepEqual(JSON.parse(result.data.ms_decision.result), answers);

  const invalid = { ...parameters, questions: JSON.stringify({ refund: { type: "noul" } }) };
  const invalidResult = await decide(invalid);
  t.deepEqual(invalidResult.data.ms_decision.errors, [
    "Microsoft Decision requires a nonempty map of valid typed questions",
  ]);
  for (const argument of ["stream", "async"]) {
    const deferred = await decide(invalid, `, ${argument}: true`);
    t.regex(deferred.errors?.[0]?.message ?? "", new RegExp(`Unknown argument "${argument}"`));
  }

  const app = express();
  app.use(express.json());
  registerGenericPathwayRoutes(app, pathways, server);
  const http = app.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.teardown(() => new Promise((resolve) => http.close(resolve)));
  const rest = await fetch(`http://127.0.0.1:${http.address().port}/rest/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(invalid),
  });
  t.is(rest.status, 404);
  await rest.text();

  const model = modelEndpoints[definition.model];
  const { plugin } = new ModelExecutor(definition, model);
  const request = { selectedEndpoint: model.endpoints[0] };
  t.deepEqual(scopes, ["https://cognitiveservices.azure.com/.default"]);
  t.is(calls.length, 1);
  t.deepEqual(calls[0], {
    url: "https://example-decision-resource.services.ai.azure.com/providers/microsoft/v1/systemone",
    body: { model: "ms-decision-1-1", state, questions },
    maxRedirects: 0,
    headers: { "Content-Type": "application/json", Authorization: "Bearer fixture-entra-token" },
  });
  await t.throwsAsync(() => plugin.execute("", { ...parameters, state: "null" }), { message: /state must/ });
  await t.throwsAsync(() => plugin.execute("", { ...parameters, state: JSON.stringify("a".repeat(1024 * 1024)) }), { message: /payload exceeds/ });
  await t.throwsAsync(() => plugin.execute("", { ...parameters, questions: "{}" }), { message: /questions/ });
  t.is(calls.length, 1);
  axios.post = async () => ({ data: { answers: { refund: answers.refund } } });
  await t.throwsAsync(() => plugin.execute("", parameters, null, request), { message: /invalid answers/ });
  axios.post = async () => ({ data: { answers: { ...answers, refund: { type: "noul", noul: 1.5 } } } });
  await t.throwsAsync(() => plugin.execute("", parameters, null, request), { message: /invalid answers/ });
  axios.post = async () => {
    throw Object.assign(new Error("test-credential Refund request"), { response: { status: 429 } });
  };
  await t.throwsAsync(() => plugin.execute("", parameters, null, request), { message: "Microsoft Decision request failed (429)" });

  for (const canceledId of ["decision-child", "decision-root"]) {
    const requestId = "decision-child";
    const rootRequestId = "decision-root";
    const release = retainRequest(requestId, rootRequestId);
    try {
      let signal;
      let markStarted;
      const started = new Promise((resolve) => { markStarted = resolve; });
      axios.post = async (_url, _body, options) => {
        signal = options.signal;
        markStarted();
        if (!signal) return { data: { answers } };
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("canceled")), { once: true });
        });
      };

      const pending = plugin.execute("", parameters, null, { ...request, requestId, pathwayResolver: { rootRequestId } });
      const rejection = t.throwsAsync(pending, { message: "Microsoft Decision request canceled" });
      await Promise.race([started, pending.catch(() => {})]);
      cancelLocalRequest(canceledId);
      await rejection;
      t.true(signal?.aborted);
      t.is(requestState[requestId].abortCallbacks, undefined);
      t.is(requestState[rootRequestId].abortCallbacks, undefined);
    } finally {
      release();
    }
  }
  getToken = async () => { throw new Error("private token diagnostic"); };
  axios.post = async () => { t.fail("POST must not run after an identity failure"); };
  await t.throwsAsync(() => plugin.execute("", parameters, null, request), {
    message: "Microsoft Decision request failed",
  });

  const requestId = "decision-token-wait";
  const release = retainRequest(requestId);
  try {
    let markStarted;
    const started = new Promise((resolve) => { markStarted = resolve; });
    let tokenSignal;
    let finishToken;
    const delayedToken = new Promise((resolve) => { finishToken = resolve; });
    getToken = async (_scope, options) => {
      tokenSignal = options?.abortSignal;
      markStarted();
      return delayedToken;
    };
    const pending = plugin.execute("", parameters, null, { ...request, requestId });
    const rejection = t.throwsAsync(pending, { message: "Microsoft Decision request canceled" });
    await Promise.race([started, pending.catch(() => {})]);
    cancelLocalRequest(requestId);
    t.true(tokenSignal?.aborted);
    finishToken({ token: "late-fixture-token" });
    await rejection;
    t.is(requestState[requestId].abortCallbacks, undefined);
  } finally {
    release();
  }

});
