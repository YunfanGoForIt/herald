import {OWNER,profile} from '../core/profile.mjs';

export const compactInstructions = `用${profile.language}概括本次会话，保留发起人、请求和意图，关键事实和结论（含链接、编号、群名与时间），外部操作和结果位置，待办事项、等待对象和下一步，以及所有者的偏好和纠正。删去原始工具输出和重复内容。`;
const main = (profile.scenes || []).find(s => s?.main)?.id;
export const distillPrompt = `【整理知识】这是会话闲置后系统发起的后台任务。禁止发送消息或执行外部写操作。
回顾会话和 /session/notes.md，把长期有用的内容保存到知识库。
- 包括人员与职责、项目事实、目标、时间线、决定及原因、约定与偏好、流程与修复办法、文档与群聊位置、可复用的方法和结果。
- 先用 knowledge 搜索。已有页面请合并更新、标注日期、纠正过时内容，否则新建。每页一个主题，传 path（people/<姓名>.md、projects/<项目>.md、howto/、decisions/、refs/ 等）和一句话 summary。
- 忽略闲聊、临时答复、凭据和重复内容。组织知识放入对应组织（scope=组织 id${main ? '，主组织为 '+main : ''}）。仅${OWNER}的个人事务放入 private。范围被拒绝时请选择允许的范围。
- 无内容可保存时跳过写入。一次检索后集中写入，整个过程最多三步。
完成后只输出 NO_REPLY。`;

export const librarianPrompt = scope => `【整理知识库 ${scope}】这是系统周期性发起的后台任务。禁止发送消息或执行外部写操作。
检查 /library/${scope}/ 的页面，目录见 INDEX.md，使用 bash 阅读全文。
1. 合并重复主题。用 remember 的 body 写回最完整的页面，用 remember delete=true 删除重复页面。
2. 以主题命名，归入 people/、projects/、orgs/、howto/、decisions/ 或 refs/。用 remember move 移动页面。
3. 更正过时或矛盾的内容，删除已失效的临时状态。存疑时保留并注明日期。
不要新增无关页面或删除仍有用的内容。完成后只输出 NO_REPLY。`;
