import { useApp } from '../context';
import { tokens } from '../format';
import type { TokenStats } from '../types';
import { Badge, Card, Facts, Stat } from '../components/ui';
import { PageHeader } from './PageHeader';
import { loadedExtensions } from '../extensions';
import { UsageScenes } from './UsageScenes';

function hitRateBadge(rate?: number | null) {
  if (rate == null || !Number.isFinite(rate)) return '—';
  const pct = `${(rate * 100).toFixed(1)}%`;
  const tone = rate >= 0.7 ? 'ok' : rate >= 0.35 ? 'warn' : 'muted';
  return <Badge tone={tone}>{pct}</Badge>;
}

function TokenBreakdown({ stats }: { stats?: TokenStats }) {
  if (!stats) return <p className="muted small">暂无数据</p>;
  return (
    <Facts
      items={[
        ['轮次', stats.runs],
        ['新输入', tokens(stats.input + stats.cacheWrite)],
        ['缓存读取', tokens(stats.cacheRead)],
        ['缓存命中率', hitRateBadge(stats.cacheHitRate)],
        ['输出', tokens(stats.output)],
        ['最大上下文', tokens(stats.maxContext)],
        ['按 API 价折合', `$${stats.apiEquivalentUsd}`],
      ]}
    />
  );
}

export function Usage() {
  const { state } = useApp();
  const summary = state.usageSummary || state.claudeTokens;
  const day = summary?.day;
  const month = summary?.month;
  const multiHarness = (state.harnesses?.length || 0) > 1;
  const dayLabel = multiHarness ? '近 24 小时用量' : '主执行器近 24 小时';
  const monthLabel = multiHarness ? '本月用量' : '主执行器本月';
  const subtitle = '汇总执行器 token 消耗与缓存命中率；折合金额按 API 单价估算，订阅账号不按 token 计费。';
  const fmtRate = (r?: number | null) => (r == null || !Number.isFinite(r) ? '—' : `${(r * 100).toFixed(1)}%`);

  return (
    <>
      <PageHeader title="用量" subtitle={subtitle} />
      <div className="stats">
        <Stat
          label={dayLabel}
          value={tokens(day?.total)}
          foot={`${day?.runs || 0} 轮 · 缓存命中 ${fmtRate(day?.cacheHitRate)}`}
        />
        <Stat
          label={monthLabel}
          value={tokens(month?.total)}
          foot={`${month?.runs || 0} 轮 · 缓存命中 ${fmtRate(month?.cacheHitRate)} · 折合 $${month?.apiEquivalentUsd ?? 0}`}
        />
      </div>
      <div className="columns">
        <Card title={dayLabel}><TokenBreakdown stats={day} /></Card>
        <Card title={monthLabel}><TokenBreakdown stats={month} /></Card>
      </div>
      <UsageScenes />
      {loadedExtensions(state).map(([name, web]) => web.usage && <web.usage key={name} />)}
    </>
  );
}
