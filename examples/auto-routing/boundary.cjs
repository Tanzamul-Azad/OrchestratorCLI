const {reconcile}=require(process.argv[2]+'/reconcile.js');
const assert=require('node:assert/strict');
const amount=2**53;
assert.deepEqual(reconcile([{id:'x',order:'Z',kind:'sale',cents:amount}]),{net:amount,ignored:0,orders:[{order:'Z',balance:amount}]});
console.log('additional boundary passed');
