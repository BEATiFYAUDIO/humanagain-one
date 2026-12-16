import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateSettlement,ticketRefundShare} from '../worker/settlement-policy.ts';

test('three ticket refunds leave two ticket shares intact',()=>{
  const price=2000,quantity=5,feeBps=1500;
  const shares=Array.from({length:quantity},(_,i)=>ticketRefundShare(price,i+1,feeBps));
  assert.equal(shares.reduce((sum,x)=>sum+x.commissionMinor,0),1500);
  const original=price*quantity-1500;
  const refunded=shares.slice(0,3).reduce((sum,x)=>sum+x.hostReductionMinor,0);
  assert.equal(original-refunded,3400);
  assert.equal(shares.slice(3).reduce((sum,x)=>sum+x.hostReductionMinor,0),3400);
});

test('an open dispute or pending refund blocks settlement',()=>{
  const base={bookingStatus:'confirmed',paymentStatus:'succeeded',eventStatus:'completed',completionSubmitted:true,reviewEndsAt:'2026-12-15T00:00:00Z',openComplaints:0,upheldComplaints:0,openNoShows:0,unreportedTickets:0,refundCount:0,cancelRequested:false,now:Date.parse('2026-12-16T00:00:00Z')};
  assert.equal(evaluateSettlement(base).state,'eligible_for_release');
  assert.equal(evaluateSettlement({...base,openComplaints:1}).state,'blocked');
  assert.equal(evaluateSettlement({...base,refundCount:1}).state,'blocked');
  assert.equal(evaluateSettlement({...base,completionSubmitted:false}).state,'pending_event_completion');
});
