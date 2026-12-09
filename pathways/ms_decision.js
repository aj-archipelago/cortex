export default {
  model: "ms-decision-1-1",
  defaultInputParameters: {},
  inputParameters: {
    state: { type: "string" },
    questions: { type: "string" },
  },
  useInputChunking: false,
  enableGenericRest: false,
  timeout: 30,
};
