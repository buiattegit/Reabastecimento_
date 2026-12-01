
const OWNER = 'buiattegit';
const REPO = 'Reabastecimento_';
const BRANCH = 'main';
const FILE = 'skus_monitorados.json';

const GH = `https://api.github.com/repos/${OWNER}/${REPO}/contents/${FILE}`;

const responseHeaders = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff'
};

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: responseHeaders
  });
}

function githubHeaders(env) {
  return {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'buiatte-reabastecimento'
  };
}

async function readGithub(env) {
  const response = await fetch(`${GH}?ref=${BRANCH}`, {
    headers: githubHeaders(env),
    cache: 'no-store'
  });

  if (!response.ok) {
    throw new Error(`GitHub leitura HTTP ${response.status}`);
  }

  const file = await response.json();
  const raw = atob(
    String(file.content || '').replace(/\s/g, '')
  );

  const bytes = Uint8Array.from(
    raw,
    c => c.charCodeAt(0)
  );

  const cfg = JSON.parse(
    new TextDecoder().decode(bytes)
  );

  if (!Array.isArray(cfg.skus)) {
    throw new Error(
      'Arquivo de configuração sem lista skus'
    );
  }

  return { cfg, sha: file.sha };
}

function base64Utf8(s) {
  const bytes = new TextEncoder().encode(s);
  let out = '';

  for (const b of bytes) {
    out += String.fromCharCode(b);
  }

  return btoa(out);
}

// Autoriza gravações somente a partir dos IPs cadastrados.
// Configure ALLOWED_EDITOR_IPS no Cloudflare.
// Separe vários IPs públicos por vírgula.
function editorAuthorized(request, env) {
  const allowed = String(
    env.ALLOWED_EDITOR_IPS || ''
  )
    .split(',')
    .map(ip => ip.trim())
    .filter(Boolean);

  if (!allowed.length) {
    return false;
  }

  const clientIp = String(
    request.headers.get('CF-Connecting-IP') || ''
  ).trim();

  return allowed.includes(clientIp);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/alerts/deleted') return deletedAlertRoute(request, env);
    if (url.pathname === '/api/tasks') return taskRoute(request, env);
    if (url.pathname !== '/api/config') {
      return env.ASSETS.fetch(request);
    }

    if (!env.GITHUB_TOKEN) {
      return reply({
        error: 'Configure GITHUB_TOKEN nos Secrets do Worker.'
      }, 503);
    }

    // Todos podem consultar a lista compartilhada.
    if (request.method === 'GET') {
      try {
        const { cfg } = await readGithub(env);
        return reply(cfg);
      } catch (e) {
        return reply({ error: e.message }, 502);
      }
    }

    if (request.method !== 'PUT') {
      return new Response('Método não permitido', {
        status: 405,
        headers: {
          Allow: 'GET, PUT'
        }
      });
    }

    // A gravação permanece bloqueada sem IP autorizado.
    if (!env.ALLOWED_EDITOR_IPS) {
      return reply({
        error: 'Gravação desabilitada: configure ALLOWED_EDITOR_IPS no Cloudflare.'
      }, 503);
    }

    if (!editorAuthorized(request, env)) {
      return reply({
        error: 'Edição não autorizada nesta rede. Verifique ALLOWED_EDITOR_IPS.'
      }, 403);
    }

    if (
      Number(
        request.headers.get('content-length') || 0
      ) > 20000
    ) {
      return reply({
        error: 'Requisição muito grande'
      }, 413);
    }

    try {
      const body = await request.json();

      if (
        !body ||
        !Array.isArray(body.skus) ||
        body.skus.length > 10000
      ) {
        return reply({
          error: 'Lista de SKUs inválida'
        }, 400);
      }

      const skus = [
        ...new Set(
          body.skus.map(
            v => String(v).trim().toUpperCase()
          )
        )
      ].sort();

      if (
        skus.some(
          v =>
            !v ||
            v.length > 100 ||
            !/^[A-Z0-9._\/-]+$/.test(v)
        )
      ) {
        return reply({
          error: 'SKU com formato inválido'
        }, 400);
      }

      const { cfg, sha } = await readGithub(env);

      // Recebe mínimos somente dos SKUs enviados,
      // sem apagar configurações anteriores.
      const received = body.minimos;

      if (
        received !== undefined &&
        (
          received === null ||
          typeof received !== 'object' ||
          Array.isArray(received)
        )
      ) {
        return reply({
          error: 'Mapa de mínimos inválido'
        }, 400);
      }

      const minimos = { ...(cfg.minimos || {}) };

      for (const sku of skus) {
        const value =
          received &&
          Object.prototype.hasOwnProperty.call(received, sku)
            ? Number(received[sku])
            : Number(minimos[sku]);

        if (
          !Number.isSafeInteger(value) ||
          value < 1 ||
          value > 100000
        ) {
          // Se não veio mínimo, aplica 1.
          // Valores explícitos inválidos são rejeitados.
          if (
            received &&
            Object.prototype.hasOwnProperty.call(received, sku)
          ) {
            return reply({
              error: `Mínimo inválido para ${sku}`
            }, 400);
          }

          minimos[sku] = 1;
        } else {
          minimos[sku] = value;
        }
      }

      const updated = {
        ...cfg,
        skus,
        minimos
      };

      const res = await fetch(GH, {
        method: 'PUT',
        headers: {
          ...githubHeaders(env),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          message: 'Atualiza SKUs monitorados pelo painel',
          content: base64Utf8(
            JSON.stringify(updated, null, 2) + '\n'
          ),
          sha,
          branch: BRANCH
        })
      });

      if (!res.ok) {
        return reply({
          error: `GitHub gravação HTTP ${res.status}`,
          detail: (await res.text()).slice(0, 300)
        }, res.status === 409 ? 409 : 502);
      }

      return reply({
        ok: true,
        skus,
        quantidade: skus.length
      });

    } catch (e) {
      return reply({
        error: e.message || 'Erro interno'
      }, 500);
    }
  }
};

// Tarefas: arquivo JSON no repositorio atual, com controle otimista por SHA.
async function taskRoute(request,env){
 if(!editorAuthorized(request,env))return reply({error:'Rede não autorizada para tarefas.'},403);
 if(!env.GITHUB_TOKEN)return reply({error:'Configure o token do GitHub.'},503);
 const repo=REPO;
 const base=`https://api.github.com/repos/${OWNER}/${repo}`;
 const headers=githubHeaders(env), path=base+'/contents/tarefas_reabastecimento.json';
 try{
 async function load(){const r=await fetch(path+'?ref=main',{headers,cache:'no-store'});if(r.status===404)return {tasks:[],sha:null};if(!r.ok)throw Error('GitHub leitura HTTP '+r.status);const f=await r.json();const tasks=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(f.content.replace(/\s/g,'')),c=>c.charCodeAt(0))));if(!Array.isArray(tasks))throw Error('Arquivo de tarefas inválido');return {tasks,sha:f.sha};}
 const properName=v=>String(v||'').trim().toLocaleLowerCase('pt-BR').split(/\s+/).map((s,i)=>i&&['de','da','do','das','dos','e'].includes(s)?s:s.charAt(0).toLocaleUpperCase('pt-BR')+s.slice(1)).join(' ');
 const cutoff=Date.now()-15*86400000;
 const recent=tasks=>tasks.map(t=>({...t,conferente:t.conferente?properName(t.conferente):null})).filter(t=>t.status!=='Confirmado'||Date.parse(t.confirmed_at)>=cutoff);
 if(request.method==='GET'){const {tasks}=await load();return reply({tasks:recent(tasks).sort((a,b)=>b.created_at.localeCompare(a.created_at))});}
 if(request.method!=='POST')return reply({error:'Método inválido'},405);
 if(request.headers.get('Origin')!==new URL(request.url).origin)return reply({error:'Origem não autorizada'},403);
 const raw=await request.text();if(raw.length>12000)return reply({error:'Requisição muito grande'},413);
 let b;try{b=JSON.parse(raw)}catch{return reply({error:'JSON inválido'},400)}
 if(!b||typeof b!=='object')return reply({error:'Dados inválidos'},400);
 const clean=(v,n)=>typeof v==='string'&&v.trim().length<=n?v.trim():'';const now=new Date().toISOString();
 for(let attempt=0;attempt<4;attempt++){
 const {tasks:stored,sha}=await load();const tasks=recent(stored);
 if(b.action==='create'){
 const sku=clean(b.sku,100).toUpperCase(),origin=clean(b.origin,100),destination=clean(b.destination,100),lot=clean(b.lot,100),manufacture=clean(b.manufacture,10),available=Number(b.available);
 if(!sku||!origin||!Number.isFinite(available)||available<=0)return reply({error:'Dados da tarefa inválidos.'},400);
 if(tasks.some(t=>t.sku===sku&&t.status!=='Confirmado'))return reply({error:'Já existe tarefa aberta para este SKU.'},409);
 tasks.push({id:crypto.randomUUID(),sku,origin,destination,lot,manufacture,available,sector:clean(b.sector,150),analista:properName(clean(b.name,120)),status:'Pendente',created_at:now});
 }else if(['start','finish','release','confirm'].includes(b.action)){
 const id=clean(b.id,50),name=properName(clean(b.name,120)),address=clean(b.address,100);if(!id||!name||(b.action==='finish'&&!address))return reply({error:'Preencha os campos obrigatórios.'},400);
 const t=tasks.find(t=>t.id===id);if(!t||(b.action==='confirm'?t.status!=='Concluída':b.action==='start'?t.status!=='Pendente':t.status!=='Em andamento'||t.conferente!==name))return reply({error:'Tarefa indisponível ou nome diferente do conferente que assumiu.'},409);
 if(b.action==='start'){if(!['T1','T2','T3'].includes(b.turno))return reply({error:'Informe o turno.'},400);Object.assign(t,{status:'Em andamento',conferente:name,turno:b.turno,started_at:now});}
 if(b.action==='finish'){const quantity=Number(b.quantity);if(!Number.isSafeInteger(quantity)||quantity<1)return reply({error:'Informe a quantidade movimentada.'},400);Object.assign(t,{status:'Concluída',completed_address:address,completed_at:now,quantity});}
 if(b.action==='confirm')Object.assign(t,{status:'Confirmado',confirmed_at:now,confirmed_by:name});
 if(b.action==='release')Object.assign(t,{status:'Pendente',conferente:null,turno:null,started_at:null});
 }else return reply({error:'Ação inválida'},400);
 const r=await fetch(path,{method:'PUT',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({message:'Atualiza tarefas de reabastecimento',content:base64Utf8(JSON.stringify(tasks,null,2)+'\n'),branch:'main',...(sha?{sha}:{})})});
 if(r.ok)return reply({ok:true});if(r.status!==409&&r.status!==422)throw Error('GitHub gravação HTTP '+r.status);
 }
 return reply({error:'Conflito de atualização. Atualize as tarefas e tente novamente.'},409);
 }catch(e){return reply({error:e.message||'Falha ao acessar tarefas.'},502)}
}

// Shared deletion markers; separate from Python-generated stock manifests.
async function deletedAlertRoute(request, env) {
  if (!env.GITHUB_TOKEN) return reply({error:'GITHUB_TOKEN não configurado'},503);
  const path=`https://api.github.com/repos/${OWNER}/${REPO}/contents/alertas_excluidos.json`;
  async function read(){const r=await fetch(`${path}?ref=${BRANCH}`,{headers:githubHeaders(env),cache:'no-store'});if(r.status===404)return {ids:[],sha:null};if(!r.ok)throw Error('GitHub HTTP '+r.status);const f=await r.json();const d=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(f.content.replace(/\s/g,'')),c=>c.charCodeAt(0))));if(!Array.isArray(d.ids))throw Error('Arquivo de exclusões inválido');return {ids:d.ids,sha:f.sha};}
  try {
    if(request.method==='GET'){const d=await read();return reply({ids:d.ids});}
    if(request.method!=='POST')return reply({error:'Método não permitido'},405);
    if(!editorAuthorized(request,env))return reply({error:'Rede não autorizada para excluir alertas'},403);
    const body=await request.json();if(!Array.isArray(body.ids)||!body.ids.length||body.ids.length>1000||body.ids.some(id=>typeof id!=='string'||! /^[a-f0-9]{24}$/.test(id)))return reply({error:'IDs inválidos'},400);
    for(let attempt=0;attempt<3;attempt++){const old=await read();const ids=[...new Set([...old.ids,...body.ids])];const payload={message:'Atualizar exclusões de alertas',branch:BRANCH,content:base64Utf8(JSON.stringify({ids}))};if(old.sha)payload.sha=old.sha;const r=await fetch(path,{method:'PUT',headers:{...githubHeaders(env),'Content-Type':'application/json'},body:JSON.stringify(payload)});if(r.ok)return reply({ids});if(r.status!==409&&r.status!==422)throw Error('GitHub gravação HTTP '+r.status);}
    return reply({error:'Conflito de atualização; tente novamente'},409);
  }catch(e){return reply({error:e.message},502);}
}
