import { readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

const file = `${homedir()}/.config/agentos/model`;

export async function defaultModel() {
  try {
    const id = (await readFile(file, 'utf8')).trim();
    if (!/^[\w.:-]+$/.test(id)) throw new Error(`Invalid model in ${file}`);
    return id;
  } catch (error) {
    if (error.code === 'ENOENT') return 'auto';
    throw error;
  }
}

export function modelIntent(input) {
  const text = input.trim().replace(/[?？。！!]+$/, '').replace(/^(?:请)?(?:帮我|给我|请问)\s*/, '').trim();
  if (/^(?:\/models|(?:list|show)(?: available)? models|(?:查看|列出|显示)?(?:所有|全部)?(?:可用|支持的)?模型(?:列表|有哪些)|(?:有|支持)哪些(?:可用)?模型|(?:查看|列出|显示)(?:所有|全部|可用)?模型)$/i.test(text)) {
    return { action: 'list' };
  }
  if (/^(?:\/model|(?:what(?:'s| is) |show )?(?:the )?(?:current |default )?model|(?:现在|当前|你)?(?:默认)?(?:使用的?|用的?)?(?:的)?模型(?:是|用的?|使用的?)?(?:哪个|那个|什么)?|(?:现在|当前|你)?(?:默认)?(?:使用|用)(?:的是|的)?(?:哪个|那个|什么)模型)$/i.test(text)) {
    return { action: 'show' };
  }
  const match = text.match(/^(?:\/model\s+|(?:set|switch|change)(?: the)?(?: default)? model(?: to)?\s+|请?(?:把|将)?(?:设置|切换|更改|修改)?(?:默认)?模型(?:设置|切换|改|修改)?(?:为|成|到|[:：])\s*)([\w.:-]+(?: +[\w.:-]+)*)$/i)
    ?? text.match(/^请?(?:切换到|使用|换成)\s*(auto|(?:gpt|claude|gemini|mai|grok|hydrafusion)[ -][\w.-]+(?: +[\w.-]+)*)$/i);
  if (match) return { action: 'set', name: match[1] };
}

export async function selectModel(client, session, name, save = saveModel) {
  const key = name.toLowerCase();
  const model = key === 'auto' ? { id: 'auto' } : (await client.listModels()).find(
    item => item.id.toLowerCase() === key || item.name?.toLowerCase() === key);
  if (!model || model.policy?.state === 'disabled') {
    throw new Error(`Unavailable model: ${name}. Ask for "list models" to see available choices.`);
  }
  if (session) {
    await session.setModel(model.id);
    const active = await session.rpc.model.getCurrent();
    if (active.modelId !== model.id) throw new Error(`Model change not confirmed: ${model.id}`);
  }
  await save(model.id);
  return model.id;
}

async function saveModel(id) {
  const temp = `${file}.${randomUUID()}`;
  await writeFile(temp, `${id}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temp, file);
}
