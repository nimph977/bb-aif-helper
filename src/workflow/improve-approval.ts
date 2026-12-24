import type { HistoryRow } from '../checks/check-history.ts';
import { withoutStartNotice } from '../../lib/handoff-core/seam/start-notice.ts';
import type { Snapshot } from '../model.ts';
import { asksToApplyPlanChanges } from '../chat/confirmation.ts';

/** Parse initial `@target` and flags (`+peer`, `+check`, `--no-check`, `--list`) from `/aif-improve` arguments. */
export function improveArguments(input: string) {
  const pattern = /^(?:"([^"]+)"|'([^']+)'|(@(?:"[^"]+"|'[^']+'|[^\s]+)|\S+))(?:\s+|$)/;
  let rest = input.trim(), target = '', peer = false, check = false, list = false;
  const args: string[] = [];
  while (rest) {
    const m = rest.match(pattern);
    if (!m) break;
    const token = m[1] ?? m[2] ?? m[3];
    if (token.startsWith('@') && !target) { target = token.slice(1).replace(/^["']|["']$/g,''); args.push(m[0].trim()); }
    else if (['+peer','+check','--no-check','--list'].includes(token) && m[3] === token) {
      if (token === '+peer') peer = true;
      else { args.push(token); if (token === '+check') check = true; if (token === '--list') list = true; }
    } else break;
    rest = rest.slice(m[0].length);
  }
  if (list) return { list,peer:false,target,args:'--list' };
  if (check && peer) throw new Error('Выберите +peer или +check для текущего Improve.');
  if (peer && !args.includes('--no-check')) args.push('--no-check');
  return { list,peer,target,args:[...args,rest].filter(Boolean).join(' ') };
}

export const IMPROVE_APPROVAL = 'apply-improvements';
export function pendingImproveProposal(rows: HistoryRow[], output: string | null, target: Snapshot['target']) {
  if (!target || target.kind === 'basic' || target.kind === 'fix' || !output || !asksToApplyPlanChanges(output)) return null;
  const ordered = withoutStartNotice(rows).sort((a, b) => b.seq - a.seq);
  const latest = ordered.find(row => row.type === 'client/turn/requested' || row.type === 'item/completed'
    && row.data.item.type === 'agentMessage' && !row.data.item.parentToolCallId
    && row.data.item.text.replace(/::aif-chat\{[^\n]*\}/g, '').trim());
  if (latest?.type !== 'item/completed' || latest.data.item.type !== 'agentMessage'
    || latest.data.item.text.trim() !== output.trim()) return null;
  const request = ordered.find(row => row.type === 'client/turn/requested' && row.seq < latest.seq);
  if (request?.type !== 'client/turn/requested') return null;
  const text = request.data.input.filter(part => part.type === 'text' && part.visibility !== 'agent-only')
    .map(part => part.type === 'text' ? part.text : '').join('\n').trim();
  const launch = text.match(/^[/$]aif-improve(?:[ \t]+([^\r\n]+))?(?:\r?\n|$)/);
  if (!launch) return null;
  let argument = (launch[1] ?? '').trim().replace(/^(?:"([^"]*)"|'([^']*)')$/, '$1$2').replaceAll('\\', '/').replace(/^@/, '');
  try {
    const parsed=improveArguments((launch[1] ?? '').trim());
    if (parsed.list) return null;
    if (parsed.peer) argument=parsed.target;
  } catch { return null; }
  // An explicit launch for another plan never inherits the currently selected tab.
  const names = [target.id, target.path, target.path.replace(/\/(?:tasks|index)\.md$/, '')];
  if (argument ? !names.includes(argument) : !names.some(name => output.includes(name))) return null;
  return { seq: latest.seq, target: target.path,
    command: `Применить все предложенные в предыдущем ответе улучшения плана ${JSON.stringify(target.id)}. Только предложенные правки; выполнение плана не запускать. Если diff изменился, покажи новое предложение и запроси подтверждение.` };
}
