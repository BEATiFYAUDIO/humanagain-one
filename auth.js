const API='https://api.humanagain.one',message=document.querySelector('#authMessage'),form=document.querySelector('#loginForm');
const params=new URLSearchParams(location.search);
async function post(path,data){const response=await fetch(`${API}${path}`,{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});const result=await response.json();if(!response.ok)throw Error(result.error||'Request failed');return result}
async function start(){try{
  if(params.has('verify')){await post('/api/auth/verify',{token:params.get('verify')});message.textContent='Email verified. Please request a sign-in link.';form.hidden=false;return}
  if(params.has('token')){await post('/api/auth/complete',{token:params.get('token')});const profile=await fetch(`${API}/api/auth/me`,{credentials:'include'}).then(r=>r.json());location.replace(profile.user?.role==='admin'?'admin.html':'host.html');return}
  form.hidden=false;message.textContent='Enter your email for a private sign-in link.';
}catch(error){message.textContent=error.message;form.hidden=false}}
form.addEventListener('submit',async event=>{event.preventDefault();try{await post('/api/auth/login',{email:form.elements.namedItem('email').value});message.textContent='If this email has an account, a sign-in link is on its way.';form.hidden=true}catch(error){message.textContent=error.message}});start();
