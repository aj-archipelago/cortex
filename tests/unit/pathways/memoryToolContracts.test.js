import test from "ava";
import storeMemory from "../../../pathways/system/entity/tools/sys_tool_store_memory.js";
import searchMemory from "../../../pathways/system/entity/tools/sys_tool_remember.js";
import repairJson from "../../../pathways/system/sys_repair_json.js";

test("StoreMemory uses the structured assistant memory contract", (t) => {
  const def = storeMemory.toolDefinition[0];
  t.is(def.function.name, "StoreMemory");
  t.deepEqual(def.function.parameters.properties.action.enum, ["add", "replace", "forget"]);
  t.truthy(def.function.parameters.properties.content);
  t.regex(String(storeMemory.executePathway), /assistantMemory\(\)\.update/);
});

test("SearchMemory reads assistant memory notes without invoking a reasoning model", (t) => {
  const def = searchMemory.toolDefinition[0];
  t.is(def.function.name, "SearchMemory");
  t.regex(String(searchMemory.executePathway), /referenceMemoryNotes/);
});

test("JSON repair disables reasoning by default", (t) => {
  t.is(repairJson.inputParameters.reasoningEffort, "none");
});
