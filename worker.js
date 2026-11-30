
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

async function taskRoute(request,env){
 if(!editorAuthorized(request,env))return reply({error:'Rede não autorizada para tarefas.'},403);
 if(!env.TASKS_DB)return reply({error:'Banco TASKS_DB não configurado.'},503);
 const db=env.TASKS_DB;
 try{
 if(request.method==='GET'){const r=await db.prepare("SELECT * FROM tasks WHERE status != 'Concluída' OR datetime(completed_at) >= datetime('now','-15 days') ORDER BY created_at DESC").all();return reply({tasks:r.results});}
 if(request.method!=='POST')return reply({error:'Método inválido'},405);
 if(request.headers.get('Origin')!==new URL(request.url).origin)return reply({error:'Origem não autorizada'},403);
 const b=await request.json();const clean=(v,n)=>typeof v==='string'&&v.trim().length<=n?v.trim():'';const now=new Date().toISOString();
 if(b.action==='create'){
 const sku=clean(b.sku,100),origin=clean(b.origin,100),destination=clean(b.destination,100),lot=clean(b.lot,100),manufacture=clean(b.manufacture,10),available=Number(b.available);
 if(!sku||!origin||!Number.isFinite(available)||available<=0)return reply({error:'Dados da tarefa inválidos.'},400);
 const r=await db.prepare("INSERT OR IGNORE INTO tasks (id,sku,origin,destination,lot,manufacture,available,status,created_at) VALUES (?,?,?,?,?,?,?,'Pendente',?)").bind(crypto.randomUUID(),sku,origin,destination,lot,manufacture,available,now).run();if(!r.meta.changes)return reply({error:'Já existe tarefa aberta para este SKU.'},409);
 }else if(b.action==='release'){
 const id=clean(b.id,50),name=clean(b.name,120);if(!id||!name)return reply({error:'Informe o nome.'},400);const r=await db.prepare("UPDATE tasks SET status='Pendente',conferente=NULL,started_at=NULL WHERE id=? AND status='Em andamento' AND conferente=?").bind(id,name).run();if(!r.meta.changes)return reply({error:'Tarefa indisponível ou nome diferente.'},409);
 }else if(b.action==='start'||b.action==='finish'){
 const id=clean(b.id,50),name=clean(b.name,120),address=clean(b.address,100);if(!id||!name||(b.action==='finish'&&!address))return reply({error:'Preencha os campos obrigatórios.'},400);
 const r=b.action==='start'?await db.prepare("UPDATE tasks SET status='Em andamento',conferente=?,started_at=? WHERE id=? AND status='Pendente'").bind(name,now,id).run():await db.prepare("UPDATE tasks SET status='Concluída',completed_address=?,completed_at=? WHERE id=? AND status='Em andamento' AND conferente=?").bind(address,now,id,name).run();if(!r.meta.changes)return reply({error:'Tarefa indisponível ou nome diferente do conferente que assumiu.'},409);
 }else return reply({error:'Ação inválida'},400);
 return reply({ok:true});
 }catch(e){return reply({error:'Não foi possível acessar as tarefas. Verifique o banco D1.'},500)}
}
