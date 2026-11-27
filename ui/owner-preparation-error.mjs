// Plugin hosts can retain a fixed error code in the message even when the
// outer code is plugin_request_failed. Never render upstream diagnostic text.
export function ownerPreparationError(error) {
  const evidence = [error?.code,error?.requestCode,error?.message].filter(s=>typeof s==="string").join(" ");
  if (/\b(pilot_feishu_unavailable|OWNER_ACCOUNT_FEISHU_CHANGED)\b/.test(evidence))
    return "当前项目的飞书连接不可用。请等本项目重新连接后，再准备指令。";
  if (/\bpilot_predecessor_unconfirmed\b/.test(evidence))
    return "未能核实前序试验的结清回执，请负责人核对原账本。";
  if (/\b(pilot_handoff_unconfirmed|pilot_site_identity_changed|pilot_site_roster_changed)\b/.test(evidence))
    return "当前发布交接、进程身份或项目名单未通过核验，请联系负责人。";
  if (/\b(pilot_approval_unconfirmed|OWNER_ACCOUNT_APPROVAL_CHANGED)\b/.test(evidence))
    return "项目原授权未通过核验，请负责人核对原私聊决定。";
  if (/\bOWNER_ACCOUNT_(?:PROJECT|SERVICE|SESSION|BINDING)_CHANGED\b/.test(evidence))
    return "负责人会话或项目绑定已变化，请核对后重新准备。";
  if (/\bOWNER_ACCOUNT_[A-Z_]+\b/.test(evidence))
    return "无法核验本次订阅账户与远端工作区。请检查本机账户选择后重新准备。";
  return "本次未能准备指令，请负责人查看运行状态后再试。";
}
