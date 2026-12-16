export type ObligationState='pending_event_completion'|'pending_review'|'eligible_for_release'|'transfer_processing'|'transferred_to_connected_account'|'bank_payout_pending'|'paid'|'blocked'|'refunded'|'failed';
export type SettlementFacts={bookingStatus:string;paymentStatus:string;eventStatus:string;completionSubmitted:boolean;reviewEndsAt:string|null;openComplaints:number;upheldComplaints:number;openNoShows:number;unreportedTickets:number;refundCount:number;cancelRequested:boolean;now:number};
export function ticketRefundShare(priceMinor:number,ordinal:number,feeBps:number){
  const commissionMinor=Math.round(priceMinor*ordinal*feeBps/10000)-Math.round(priceMinor*(ordinal-1)*feeBps/10000);
  return {commissionMinor,hostReductionMinor:priceMinor-commissionMinor};
}
export function evaluateSettlement(f: SettlementFacts):{state:ObligationState;reason:string|null}{
  if(f.bookingStatus==='refunded'||f.paymentStatus==='refunded')return {state:'refunded',reason:'Customer refund completed'};
  if(f.bookingStatus!=='confirmed'||f.paymentStatus!=='succeeded')return {state:'blocked',reason:'Payment is not settled'};
  if(f.refundCount)return {state:'blocked',reason:'Refund activity requires review'};
  if(f.cancelRequested||f.eventStatus==='cancelled')return {state:'blocked',reason:'Event cancellation requires resolution'};
  if(f.openComplaints)return {state:'blocked',reason:'Customer complaint requires resolution'};
  if(f.upheldComplaints)return {state:'blocked',reason:'Customer complaint was upheld; refund or exception resolution required'};
  if(f.openNoShows)return {state:'blocked',reason:'No-show report requires review'};
  if(f.eventStatus!=='completed'||!f.completionSubmitted)return {state:'pending_event_completion',reason:'Host completion and administrator review required'};
  if(f.unreportedTickets)return {state:'pending_review',reason:'Attendance records are incomplete'};
  if(!f.reviewEndsAt||Date.parse(f.reviewEndsAt)>f.now)return {state:'pending_review',reason:'Post-event review window is open'};
  return {state:'eligible_for_release',reason:null};
}
