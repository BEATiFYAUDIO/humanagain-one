const API='https://api.humanagain.one';
const cards=document.querySelector('#cards'),modal=document.querySelector('#modal'),body=document.querySelector('#modalBody');
let experiences=[];
const money=(minor,currency='cad')=>new Intl.NumberFormat('en-CA',{style:'currency',currency:currency.toUpperCase()}).format(minor/100);
const imageUrl=key=>/^[a-zA-Z0-9_-]+\.(webp|jpeg|png)$/.test(key||'')?`${API}/api/images/${key}`:'assets/campfire.webp';
const node=(tag,className,text)=>{const e=document.createElement(tag);if(className)e.className=className;if(text!==undefined)e.textContent=text;return e};
function render(filter='all'){
  const shown=experiences.filter(e=>filter==='all'||e.category===filter);
  cards.replaceChildren();
  for(const e of shown){
    const card=node('button','experience');card.type='button';
    const photo=node('div','card-photo'),img=node('img'),tag=node('span','tag',e.category);
    img.src=imageUrl(e.image_key);img.alt=e.title;photo.append(img,tag);
    card.append(photo,node('div','metadata',`${e.location} · ${e.duration_minutes} minutes`),node('h3','',e.title),node('p','description',e.description),node('div','price',`${money(e.price_minor,e.currency)} / person`));
    card.addEventListener('click',()=>showExperience(e.id));cards.append(card);
  }
  document.querySelector('#result').textContent=`${shown.length} experiences shown.`;
  document.querySelector('#marketStatus').textContent=shown.length?'':'No upcoming experiences are available yet.';
}
async function load(){
  try{const response=await fetch(`${API}/api/experiences`);if(!response.ok)throw Error('unavailable');experiences=(await response.json()).items;render();}
  catch{document.querySelector('#marketStatus').textContent='Experiences are temporarily unavailable. Please check back soon.';}
}
for(const b of document.querySelectorAll('[data-filter]'))b.addEventListener('click',()=>{for(const x of document.querySelectorAll('[data-filter]')){x.classList.toggle('selected',x===b);x.setAttribute('aria-pressed',String(x===b))}render(b.dataset.filter)});
async function showExperience(id){
  body.replaceChildren(node('p','', 'Loading experience…'));modal.showModal();
  try{
    const response=await fetch(`${API}/api/experiences/${encodeURIComponent(id)}`);if(!response.ok)throw Error('unavailable');
    const {item,dates,images}=await response.json();body.replaceChildren();
    const img=node('img');img.src=imageUrl(images[0]?.object_key);img.alt=images[0]?.alt_text||item.title;
    const title=node('h2','',item.title);title.id='modalTitle';
    body.append(img,node('p','eyebrow green',`${item.category} · ${item.location}`),title,node('p','',item.description),node('p','',`${money(item.price_minor,item.currency)} per person · ${item.duration_minutes} minutes`));
    if(item.included)body.append(node('p','',`Included: ${item.included}`));
    if(item.accessibility)body.append(node('p','',`Accessibility: ${item.accessibility}`));
    if(item.cancellation_policy)body.append(node('p','',`Cancellation: ${item.cancellation_policy}`));
    if(!dates.some(date=>date.available>0)){body.append(node('p','notice',dates.length?'All upcoming dates are sold out.':'No dates are currently available.'));return;}
    const form=node('form');const dateLabel=node('label','', 'Date');const select=node('select');select.required=true;
    for(const date of dates){const option=node('option','',`${new Intl.DateTimeFormat('en-CA',{dateStyle:'full',timeStyle:'short',timeZone:date.timezone}).format(new Date(date.starts_at))} · ${date.available} spots`);option.value=date.id;option.disabled=date.available<1;select.append(option)}
    const quantity=node('select');
    function updateQuantity(){const available=dates.find(date=>date.id===select.value)?.available||0;quantity.replaceChildren();for(let i=1;i<=Math.min(10,available);i++){const option=node('option','',String(i));option.value=String(i);quantity.append(option)}}
    select.selectedIndex=dates.findIndex(date=>date.available>0);updateQuantity();select.addEventListener('change',updateQuantity);
    const name=node('input'),email=node('input');name.required=email.required=true;name.maxLength=120;email.type='email';email.maxLength=254;name.autocomplete='name';email.autocomplete='email';
    const button=node('button','button dark',item.price_minor?'Continue to secure checkout':'Reserve free ticket');button.type='submit';
    const status=node('p');status.setAttribute('aria-live','polite');
    form.append(dateLabel,select,node('label','','Tickets'),quantity,node('label','','Your name'),name,node('label','','Email for your tickets'),email,button,status);body.append(form);
    form.addEventListener('submit',async event=>{event.preventDefault();button.disabled=true;status.textContent='Reserving your tickets…';try{
      const result=await fetch(`${API}/api/bookings`,{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({occurrenceId:select.value,quantity:Number(quantity.value),name:name.value,email:email.value})});
      const booking=await result.json();if(!result.ok)throw Error(booking.error||'Booking unavailable');
      if(booking.checkoutUrl)location.assign(booking.checkoutUrl);else location.assign(`booking.html?reference=${encodeURIComponent(booking.bookingReference)}`);
    }catch(error){status.textContent=error.message;button.disabled=false}});
  }catch{body.replaceChildren(node('p','notice','This experience is temporarily unavailable.'))}
}
document.querySelector('#hostButton').addEventListener('click',()=>location.assign('host.html'));
document.querySelector('#closeModal').addEventListener('click',()=>modal.close());
modal.addEventListener('click',event=>{if(event.target===modal)modal.close()});
load();
