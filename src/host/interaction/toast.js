/**
 * The toast a Feishu card click answers the frame with.
 *
 * v1's daemon answered `card.action.trigger` **synchronously in the response frame**
 * (`onCardAction` → `CardActionTriggerResponse{Toast|Card}`); that answer is what
 * makes the client fold the click bubble. v2 acked every frame with `data:null`,
 * so the bubble stayed open — the 2026-12-01 「气泡点击后没有折叠」 report.
 *
 * The card itself is already frozen through `settleCard` (v1's `resolve_card`), so a
 * one-line toast is the v1-equivalent acknowledgement, not a second copy of the
 * result.
 */

/**
 * Map one click outcome to its toast payload.
 *
 * @param {{handled?: boolean, kind?: string, reason?: string,
 *          preset?: string, gear?: {ok?: boolean, error?: string},
 *          error?: string}} result the bridge/orchestrator click outcome
 * @returns {{type: 'success'|'info'|'error'|'warning', content: string}|null}
 *          null when the click carries nothing worth saying (the client then folds
 *          the bubble with no toast, which is also what v1 did for unknown values)
 */
export function toastFor(result) {
  if (result === null || typeof result !== 'object') return null;
  if (result.handled !== true) {
    return { type: 'warning', content: '⚠️ 这个卡片已失效或按钮不被支持。' };
  }
  const kind = String(result.kind ?? '');
  const reason = String(result.reason ?? '');
  const preset = result.preset !== undefined && String(result.preset) !== ''
    ? String(result.preset)
    : '';

  if (kind === 'approval') {
    switch (reason) {
      case 'allow':
        return { type: 'success', content: '✅ 已允许（一次）。' };
      case 'deny':
        return { type: 'info', content: '⛔ 已拒绝。' };
      case 'allow_edits':
      case 'allow_yolo':
      case 'allow-with-gear': {
        const gearOk = result.gear?.ok !== false;
        const label = reason === 'allow_yolo' || preset === 'danger-full-access' ? '完全权限' : '工作区内修改';
        return gearOk
          ? { type: 'success', content: `🚀 已允许，此后${label}（${preset}）。` }
          : { type: 'warning', content: `🚀 已允许；档位切换失败：${result.gear?.error ?? '未知原因'}。` };
      }
      case 'desktop':
        return { type: 'info', content: '🖥️ 已交回桌面（本次）。' };
      case 'desktop-session':
        return { type: 'info', content: '🖥️ 已交回桌面（本会话 24 小时）。' };
      case 'expired':
        return { type: 'warning', content: '⚠️ 这张卡已经处理过了。' };
      default:
        return { type: 'success', content: '✅ 已处理。' };
    }
  }

  if (kind === 'question') {
    switch (reason) {
      case 'plan-approved':
        return preset !== '' && result.gear?.ok !== false
          ? { type: 'success', content: `🚀 计划已批准，此后${/完全权限|全自动|danger/.test(`${reason}${preset}`) ? '完全权限' : '工作区内修改'}。` }
          : { type: 'success', content: '✅ 计划已批准。' };
      case 'plan-rejected':
      case 'plan-feedback':
        return { type: 'info', content: '📝 已作为反馈交回模型。' };
      case 'submitted':
        return { type: 'success', content: '✅ 已提交。' };
      case 'awaiting-confirmation':
        return { type: 'info', content: '📋 全部已答，请确认提交。' };
      case 'next-question':
        return { type: 'info', content: '➡️ 下一题已发出。' };
      case 'not-every-question-answered':
        return { type: 'warning', content: '⚠️ 还有未回答的题。' };
      case 're-answer':
        return { type: 'info', content: '✏️ 已重新提问。' };
      case 'expired':
        return { type: 'warning', content: '⚠️ 这张卡已经处理过了。' };
      case 'desktop':
      case 'desktop-session':
        return { type: 'info', content: '🖥️ 已交回桌面。' };
      default:
        return { type: 'success', content: '✅ 已作答。' };
    }
  }

  if (kind === 'ambiguous') {
    return { type: 'warning', content: '⚠️ 有多个等待中的请求，请带编号回复。' };
  }

  if (kind === 'command' || kind === 'command-error') {
    const name = String(result.command ?? reason ?? '命令');
    return kind === 'command'
      ? { type: 'success', content: `✅ 已执行 ${name}。` }
      : { type: 'error', content: `❌ ${result.error ?? '命令失败'}。` };
  }

  if (kind === 'archived' || kind === 'archive-stale' || kind === 'archive-active' || kind === 'archive-error') {
    switch (kind) {
      case 'archived':
        return { type: 'success', content: '✅ 已归档。' };
      case 'archive-stale':
        return { type: 'warning', content: '⚠️ 会话列表已变化，请重新选择。' };
      case 'archive-active':
        return { type: 'warning', content: '⚠️ 会话运行中，需先取消再归档。' };
      default:
        return { type: 'error', content: `❌ 归档失败：${result.error ?? '未知原因'}。` };
    }
  }

  if (result.error !== undefined) {
    return { type: 'error', content: `❌ ${String(result.error).slice(0, 120)}。` };
  }
  return { type: 'success', content: '✅ 已处理。' };
}
