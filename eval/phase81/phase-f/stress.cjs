// Generate a fresh isolated fixture after freezing the experimental policies.
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"ct-f-stress-"));
const root=path.join(tmp,"src");
fs.mkdirSync(root);
for(let i=0;i<220;i++){
  const extra=i===219?'export function remitBalance(){return dispatchPayment()}':'';
  fs.writeFileSync(path.join(root,"ledger"+i+".ts"),'export function dispatchPayment(){return '+i+'}\n'+extra);
}
const tasks=[
  ["exact","Locate remitBalance","remitBalance"],
  ["divergent","Where is the customer disbursement initiated?","remitBalance"],
  ["ambiguous","Trace dispatchPayment in ledger219.ts","dispatchPayment"],
].map(([id,prompt,symbol])=>({id,prompt,split:"synthetic-stress",expectedSymbols:[symbol],expectedFiles:["ledger219.ts"]}));
fs.writeFileSync(path.join(tmp,"tasks.json"),JSON.stringify({tasks}));
console.log(tmp);
