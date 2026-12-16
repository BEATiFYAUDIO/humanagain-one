const API='https://api.humanagain.one';
const params=new URLSearchParams(location.search),hostId=params.get('id');
async function loadHost(){
  if(!hostId||!/^host_[A-Za-z0-9_-]{3,100}$/.test(hostId))throw Error('Host profile unavailable.');
  const response=await fetch(`${API}/api/hosts/${encodeURIComponent(hostId)}`);
  if(!response.ok)throw Error('Host profile unavailable.');
  const {host,experiences}=await response.json();
  document.title=`${host.displayName} | Human Again`;
  document.querySelector('#hostName').textContent=host.displayName;
  document.querySelector('#hostBio').textContent=host.bio||`${host.displayName} hosts experiences through Human Again.`;
  const list=document.querySelector('#hostExperiences');list.replaceChildren();
  if(!experiences.length){list.textContent='Experiences will appear here when published.';return;}
  for(const experience of experiences){
    const item=document.createElement('div');item.className='panel-row';
    const title=document.createElement('h3');title.textContent=experience.title;
    const summary=document.createElement('p');summary.textContent=`${experience.location} · ${experience.description}`;
    item.append(title,summary);list.append(item);
  }
}
loadHost().catch(error=>{document.querySelector('#hostName').textContent=error.message;document.querySelector('#hostExperiences').replaceChildren()});
