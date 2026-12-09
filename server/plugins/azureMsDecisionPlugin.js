import axios from "axios";
import { applyEndpointAuth } from "../../lib/azureAuthTokenHelper.js";
import ModelPlugin from "./modelPlugin.js";
import { registerAbortRequest } from "../requestState.js";

const MAX_PAYLOAD_BYTES = 1024 * 1024;
const questionTypes = new Set(["noul", "choice", "score"]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && Boolean(value.trim());

function parseArgument(value, name) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`Microsoft Decision requires valid JSON for ${name}`);
  }
}

function isQuestion(question) {
  if (!isObject(question) || !questionTypes.has(question.type) || !isText(question.instructions)) {
    return false;
  }

  const { type, criteria } = question;
  if (type === "score") {
    return Array.isArray(criteria) && criteria.length >= 2 && criteria.every(isText);
  }
  if (type === "noul" && criteria === undefined) return true;
  if (!isObject(criteria) || !Object.values(criteria).every(isText)) return false;

  return type === "choice"
    ? Object.keys(criteria).length >= 2
    : Object.keys(criteria).every((key) => key === "true" || key === "false");
}

function isAnswer(answer, question) {
  if (!isObject(answer) || answer.type !== question.type) return false;
  switch (question.type) {
    case "noul":
      return Number.isFinite(answer.noul) && answer.noul >= 0 && answer.noul <= 1;
    case "choice":
      return typeof answer.choice === "string" && Object.hasOwn(question.criteria, answer.choice);
    case "score":
      return Number.isFinite(answer.score) && answer.score >= 0 && answer.score <= question.criteria.length - 1;
  }
}

export default class AzureMsDecisionPlugin extends ModelPlugin {
  async execute(_text, parameters, _prompt, request) {
    if (parameters.stream) throw new Error("Microsoft Decision requires a synchronous response");
    const state = parseArgument(parameters.state, "state");
    const questions = parseArgument(parameters.questions, "questions");
    if (state === null || !["string", "object"].includes(typeof state)) {
      throw new Error("Microsoft Decision state must be a string or structured JSON");
    }
    if (!isObject(questions) || !Object.keys(questions).length ||
        !Object.entries(questions).every(([key, question]) => isText(key) && isQuestion(question))) {
      throw new Error("Microsoft Decision requires a nonempty map of valid typed questions");
    }

    const model = this.model.name;
    const body = JSON.stringify({ model, state, questions });
    if (Buffer.byteLength(body) > MAX_PAYLOAD_BYTES) {
      throw new Error("Microsoft Decision payload exceeds 1 MiB");
    }

    const selectedEndpoint = request?.selectedEndpoint;
    let endpoint;
    try {
      endpoint = new URL(selectedEndpoint?.url);
    } catch {
      throw new Error("Microsoft Decision requires a valid Foundry endpoint");
    }
    if (!model || selectedEndpoint.auth?.type !== "azure-entra" || endpoint.protocol !== "https:" ||
        !endpoint.hostname.endsWith(".services.ai.azure.com") || endpoint.username || endpoint.password ||
        endpoint.pathname !== "/providers/microsoft/v1/systemone" || endpoint.search || endpoint.hash) {
      throw new Error("Microsoft Decision requires an HTTPS Foundry System One endpoint with Entra authentication");
    }

    const controller = new AbortController();
    const abort = () => controller.abort();
    const requestIds = new Set([request?.requestId, request?.pathwayResolver?.rootRequestId]);
    const dispose = [...requestIds].map((id) => registerAbortRequest(id, abort));

    let response;
    try {
      controller.signal.throwIfAborted();
      const headers = await applyEndpointAuth(
        selectedEndpoint,
        { "Content-Type": "application/json" },
        { azureAuthTokenHelper: this.config.get("azureAuthTokenHelper"), signal: controller.signal },
      );
      controller.signal.throwIfAborted();
      response = await axios.post(
        endpoint.href,
        body,
        {
          headers,
          signal: controller.signal,
          maxRedirects: 0,
          maxBodyLength: MAX_PAYLOAD_BYTES,
          maxContentLength: MAX_PAYLOAD_BYTES,
          timeout: (request?.pathway?.timeout || 30) * 1000,
        },
      );
    } catch (error) {
      if (controller.signal.aborted) throw new Error("Microsoft Decision request canceled");
      const status = error.response?.status;
      throw Object.assign(
        new Error(`Microsoft Decision request failed${status ? ` (${status})` : ""}`),
        { providerStatus: status },
      );
    } finally {
      dispose.forEach((release) => release());
    }

    const answers = response.data?.answers;
    if (!isObject(answers) || Object.keys(answers).length !== Object.keys(questions).length ||
        !Object.entries(questions).every(([key, question]) =>
          Object.hasOwn(answers, key) && isAnswer(answers[key], question))) {
      throw new Error("Microsoft Decision returned invalid answers");
    }
    return JSON.stringify(answers);
  }
}
