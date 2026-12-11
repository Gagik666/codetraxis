// Test process only. Pin one mode for both direct and service-level callers.
const path = require("node:path");
const selector = require(path.join(process.env.CODETRAXIS_SERVER_DIST,
  "utils/indexer/knowledge/budgetedEvidenceSelector.js"));
const select = selector.selectBudgetedAgentEvidence;
selector.selectBudgetedAgentEvidence = (pack,budget,counter,signal,scoring,cursor,options) =>
  select(pack,budget,counter,signal,scoring,cursor,{...options,selectionMode:process.env.E32_MODE});
