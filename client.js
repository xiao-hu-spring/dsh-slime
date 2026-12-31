window.__ModuleLoader__.load({
  id: 'dsh-slime',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    const RUN_LABELS = {
      running: '运行中',
      paused: '已暂停',
      completed: '已完成',
      failed: '失败',
      cancelled: '已取消',
    }

    const STEP_LABELS = {
      pending: '待执行',
      running: '执行中',
      completed: '已完成',
      failed: '失败',
      retrying: '待重试',
      compensated: '已补偿',
      compensation_failed: '补偿失败',
      cancelled: '已取消',
    }

    const STATUS_COLORS = {
      running: '#3b82f6',
      paused: '#d97706',
      completed: '#16a34a',
      failed: '#dc2626',
      retrying: '#d97706',
      compensated: '#0d9488',
      compensation_failed: '#dc2626',
      cancelled: '#6b7280',
      pending: '#9ca3af',
    }

    const COLORS = {
      bg: 'var(--dsw-alias-bg-base, #ffffff)',
      panel: 'var(--dsw-alias-bg-layer-1, #f6f7f9)',
      text: 'var(--dsw-alias-label-primary, #1f2328)',
      muted: 'var(--dsw-alias-label-secondary, #666666)',
      border: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.2))',
    }

    function formatTime(value) {
      if (!value) return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return String(value)
      return date.toLocaleString()
    }

    function statusColor(status) {
      return STATUS_COLORS[status] || '#6b7280'
    }

    function StatusBadge({ status, labels }) {
      const color = statusColor(status)
      return h('span', {
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          padding: '1px 8px',
          borderRadius: 999,
          fontSize: 11,
          lineHeight: '18px',
          fontWeight: 600,
          color,
          background: `color-mix(in srgb, ${color} 14%, transparent)`,
          whiteSpace: 'nowrap',
        },
      }, labels[status] || status)
    }

    function SlimeIcon({ size = 20 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 36 36',
        fill: 'none',
        'aria-hidden': true,
        focusable: false,
        style: { display: 'block', flexShrink: 0, color: COLORS.text },
      },
      h('path', {
        d: 'M18 4.5c7.4 0 12.8 5.2 12.8 12.2 0 7.6-5.1 14.2-12.8 14.2S5.2 24.3 5.2 16.7C5.2 9.7 10.6 4.5 18 4.5Z',
        fill: 'var(--dsw-alias-bg-base, #ffffff)',
        stroke: 'currentColor',
        strokeWidth: 2.2,
      }),
      h('circle', { cx: 12.4, cy: 15.6, r: 1.8, fill: 'currentColor' }),
      h('circle', { cx: 23.6, cy: 15.6, r: 1.8, fill: 'currentColor' }),
      h('path', {
        d: 'M14 22.2c2.4 1.8 5.6 1.8 8 0',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
      }))
    }

    function Badge({ children }) {
      return h('span', {
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          padding: '1px 8px',
          borderRadius: 999,
          fontSize: 11,
          lineHeight: '18px',
          color: COLORS.muted,
          background: 'color-mix(in srgb, currentColor 8%, transparent)',
          whiteSpace: 'nowrap',
        },
      }, children)
    }

    function ProgressBar({ progress }) {
      const total = Math.max(progress.total || 0, 1)
      const segments = [
        ['completed', progress.completed],
        ['compensated', progress.compensated],
        ['running', progress.running],
        ['retrying', progress.retrying],
        ['failed', progress.failed + progress.compensationFailed],
        ['cancelled', progress.cancelled],
      ]
      return h('div', {
        style: {
          display: 'flex',
          height: 5,
          borderRadius: 999,
          overflow: 'hidden',
          background: 'color-mix(in srgb, currentColor 10%, transparent)',
          marginTop: 8,
        },
      }, segments.map(([status, count]) => (
        count > 0
          ? h('div', {
            key: status,
            style: {
              width: `${(count / total) * 100}%`,
              background: statusColor(status),
            },
          })
          : null
      )))
    }

    function errorText(error) {
      if (!error) return ''
      if (typeof error === 'string') return error
      const code = error.code ? `${error.code}: ` : ''
      return `${code}${error.message || '未知错误'}`
    }

    function refsSummary(step) {
      const parts = []
      if (step.objectRefs?.length) parts.push(`对象 ${step.objectRefs.length}`)
      if (step.eventRefs?.length) parts.push(`事件 ${step.eventRefs.length}`)
      if (step.approvalRefs?.length) parts.push(`审批 ${step.approvalRefs.length}`)
      return parts.join(' · ')
    }

    function compensationText(compensation) {
      if (!compensation) return ''
      const label = compensation.status === 'succeeded'
        ? '补偿成功'
        : compensation.status === 'failed'
          ? '补偿失败'
          : compensation.status === 'pending'
            ? '补偿中'
            : compensation.status === 'available'
              ? '可补偿'
              : compensation.status || '补偿'
      const target = compensation.capabilityId ? ` · ${compensation.capabilityId}` : ''
      const detail = compensation.error
        ? ` · ${errorText(compensation.error)}`
        : compensation.message
          ? ` · ${compensation.message}`
          : ''
      return `${label}${target}${detail}`
    }

    function StepRow({ step }) {
      const refs = refsSummary(step)
      const compensation = compensationText(step.compensation)
      const error = step.error ? errorText(step.error) : ''
      return h('div', {
        style: {
          padding: '7px 0',
          borderTop: `1px solid ${COLORS.border}`,
          display: 'flex',
          flexDirection: 'column',
          gap: 3,
        },
      },
      h('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
        },
      },
      h(StatusBadge, { status: step.status, labels: STEP_LABELS }),
      h('span', { style: { fontWeight: 600 } }, step.stepId),
      h('code', {
        style: {
          fontSize: 11.5,
          color: COLORS.muted,
          background: 'color-mix(in srgb, currentColor 7%, transparent)',
          padding: '1px 5px',
          borderRadius: 4,
        },
      }, step.capabilityId),
      step.attemptCount > 0 ? h(Badge, null, `尝试 ${step.attemptCount} 次`) : null,
      step.title ? h('span', { style: { color: COLORS.muted } }, step.title) : null),
      error ? h('div', {
        style: { color: '#dc2626', fontSize: 11.5, whiteSpace: 'pre-wrap' },
      }, error) : null,
      refs ? h('div', { style: { color: COLORS.muted, fontSize: 11.5 } }, refs) : null,
      compensation ? h('div', {
        style: {
          color: step.status === 'compensation_failed' ? '#dc2626' : COLORS.muted,
          fontSize: 11.5,
        },
      }, compensation) : null)
    }

    function RunCard({ run }) {
      const progress = run.progress || {}
      const summary = [
        progress.completed ? `完成 ${progress.completed}` : '',
        progress.running ? `执行中 ${progress.running}` : '',
        progress.retrying ? `待重试 ${progress.retrying}` : '',
        progress.failed ? `失败 ${progress.failed}` : '',
        progress.compensated ? `已补偿 ${progress.compensated}` : '',
        progress.pending ? `待执行 ${progress.pending}` : '',
      ].filter(Boolean).join(' · ')

      return h('section', {
        style: {
          background: COLORS.panel,
          border: `1px solid ${COLORS.border}`,
          borderRadius: 10,
          padding: '10px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
        },
      },
      h('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
        },
      },
      h(StatusBadge, { status: run.status, labels: RUN_LABELS }),
      h('span', { style: { fontWeight: 650, fontSize: 13 } }, run.intent || run.runId),
      h('span', { style: { color: COLORS.muted, fontSize: 11.5 } }, run.runId),
      h(Badge, null, `计划 v${run.planVersion}`),
      run.sessionId ? h(Badge, null, `会话 ${run.sessionId}`) : null,
      h('span', {
        style: { marginLeft: 'auto', color: COLORS.muted, fontSize: 11.5 },
      }, formatTime(run.updatedAt))),
      run.error ? h('div', {
        style: {
          color: '#dc2626',
          fontSize: 12,
          padding: '6px 8px',
          borderRadius: 6,
          background: 'color-mix(in srgb, #dc2626 8%, transparent)',
          whiteSpace: 'pre-wrap',
        },
      }, errorText(run.error)) : null,
      run.cancelReason ? h('div', {
        style: { color: COLORS.muted, fontSize: 12 },
      }, `取消原因：${run.cancelReason}`) : null,
      summary ? h('div', { style: { color: COLORS.muted, fontSize: 11.5 } }, summary) : null,
      h(ProgressBar, { progress }),
      run.steps?.length > 0
        ? h('div', { style: { marginTop: 2 } }, run.steps.map((step) => h(StepRow, {
          key: step.stepId,
          step,
        })))
        : h('div', { style: { color: COLORS.muted, fontSize: 12 } }, '该运行还没有计划步骤。'))
    }

    function PartsSection({ parts, capabilities }) {
      return h('section', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        },
      },
      h('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          fontSize: 12,
          color: COLORS.muted,
        },
      },
      h('span', { style: { fontWeight: 650, color: COLORS.text, fontSize: 13 } }, '已注册部件'),
      h('span', null, `${parts.length} 个部件 · ${capabilities.total} 个能力（${capabilities.query} 查询 / ${capabilities.command} 命令）`)),
      parts.length === 0
        ? h('div', { style: { color: COLORS.muted, fontSize: 12 } }, '尚未注册部件。')
        : h('div', {
          style: {
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
            gap: 8,
          },
        }, parts.map((part) => h('div', {
          key: part.partId,
          style: {
            background: COLORS.panel,
            border: `1px solid ${COLORS.border}`,
            borderRadius: 8,
            padding: '8px 10px',
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          h('span', { style: { fontWeight: 600 } }, part.name || part.partId),
          h(Badge, null, `v${part.version}`)),
        h('div', { style: { color: COLORS.muted, fontSize: 11.5, marginTop: 3 } },
          `${part.partId} · ${part.trustLevel} · ${part.capabilityCount} 能力 · ${part.coverage || ''}`)))))
    }

    function SlimePanel({ rpc }) {
      const [data, setData] = useState(null)
      const [error, setError] = useState(null)
      const [loading, setLoading] = useState(true)
      const [lastLoadedAt, setLastLoadedAt] = useState(null)

      const refresh = useCallback(async () => {
        setLoading(true)
        try {
          const value = await rpc('snapshot', { limit: 20 })
          setData(value)
          setError(null)
          setLastLoadedAt(Date.now())
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          setLoading(false)
        }
      }, [rpc])

      useEffect(() => {
        refresh()
        const timer = setInterval(refresh, 3000)
        return () => clearInterval(timer)
      }, [refresh])

      const runCounts = data?.runCounts || {}
      const events = data?.events || {}

      return h('div', {
        style: {
          height: '100%',
          overflow: 'auto',
          background: COLORS.bg,
          color: COLORS.text,
          fontSize: 13,
          fontFamily: 'inherit',
        },
      },
      h('div', {
        style: {
          position: 'sticky',
          top: 0,
          zIndex: 10,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
          padding: '10px 16px',
          borderBottom: `1px solid ${COLORS.border}`,
          background: COLORS.bg,
        },
      },
      h('div', {
        style: { display: 'flex', alignItems: 'center', gap: 8, fontWeight: 650, fontSize: 14 },
      }, h(SlimeIcon, { size: 18 }), 'Slime OS'),
      data ? h(Badge, null, `${data.parts.length} 部件`) : null,
      data ? h(Badge, null, `${data.capabilities.total} 能力`) : null,
      data ? h(Badge, null, `事件 #${events.latestSeq ?? 0}`) : null,
      data ? h(Badge, null, `运行 ${runCounts.total ?? 0}`) : null,
      data && runCounts.running ? h(Badge, null, `运行中 ${runCounts.running}`) : null,
      data && runCounts.failed ? h(Badge, null, `失败 ${runCounts.failed}`) : null,
      h('button', {
        type: 'button',
        onClick: refresh,
        disabled: loading,
        style: {
          marginLeft: 'auto',
          padding: '3px 10px',
          borderRadius: 6,
          border: `1px solid ${COLORS.border}`,
          background: COLORS.panel,
          color: COLORS.text,
          cursor: loading ? 'default' : 'pointer',
          fontSize: 12,
        },
      }, loading ? '刷新中…' : '刷新'),
      lastLoadedAt ? h('span', { style: { color: COLORS.muted, fontSize: 11.5 } },
        `更新于 ${new Date(lastLoadedAt).toLocaleTimeString()}`) : null),
      error ? h('div', {
        style: {
          margin: '10px 16px 0',
          padding: '8px 10px',
          borderRadius: 8,
          color: '#b91c1c',
          background: 'color-mix(in srgb, #dc2626 10%, transparent)',
          fontSize: 12,
          whiteSpace: 'pre-wrap',
        },
      }, `Slime Host 连接失败：${error}`) : null,
      h('div', {
        style: {
          padding: '14px 16px 24px',
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
        },
      },
      h('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          fontSize: 12,
          color: COLORS.muted,
        },
      },
      h('span', { style: { fontWeight: 650, color: COLORS.text, fontSize: 13 } }, '运行与计划'),
      h('span', null, data ? `最近 ${data.runs.length} 条（共 ${data.runTotal} 条）` : '')),
      !data && loading
        ? h('div', { style: { color: COLORS.muted, fontSize: 12 } }, '正在连接 Slime Host…')
        : data && data.runs.length === 0
          ? h('div', { style: { color: COLORS.muted, fontSize: 12, lineHeight: 1.7 } },
            '还没有运行记录。Host 侧可通过 runtime.createRun(...) 记录计划、重试和补偿状态，模型上下文不会包含这些完整日志。')
          : (data?.runs || []).map((run) => h(RunCard, { key: run.runId, run })),
      data ? h(PartsSection, { parts: data.parts, capabilities: data.capabilities }) : null))
    }

    class SlimeErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        try {
          console.error('dsh-slime panel render error:', error, info)
        } catch {
          // ignore
        }
      }

      render() {
        if (!this.state.error) return this.props.children
        const message = String(
          (this.state.error && this.state.error.stack) || this.state.error || 'unknown error',
        )
        return h('div', {
          style: {
            padding: 24,
            color: COLORS.text,
            fontSize: 13,
          },
        },
        h('h2', { style: { fontSize: 16, marginBottom: 10 } }, 'Slime 面板渲染出错'),
        h('pre', {
          style: {
            whiteSpace: 'pre-wrap',
            background: COLORS.panel,
            padding: 12,
            borderRadius: 8,
            fontSize: 11.5,
          },
        }, message),
        h('button', {
          type: 'button',
          onClick: () => this.setState({ error: null }),
          style: {
            marginTop: 12,
            padding: '4px 12px',
            borderRadius: 6,
            border: `1px solid ${COLORS.border}`,
            background: COLORS.panel,
            color: COLORS.text,
          },
        }, '重试渲染'))
      }
    }

    function apply(ctx) {
      const rpc = async (method, payload) => {
        const connection = ctx.get('connection') || ctx.connection
        if (!connection || !connection.rpc) {
          throw new Error('connection 服务未就绪，请稍后重试或刷新页面')
        }
        const response = await connection.rpc.call('/slime', method, payload || {})
        if (!response || !response.ok) {
          throw new Error(response?.error?.message || 'Slime Host 请求失败')
        }
        return response.value
      }

      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: 'slime',
        order: 50,
        label: () => 'Slime',
      }, SlimeIcon))

      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: 'slime',
      }, function SlimeMain() {
        return h(SlimeErrorBoundary, null, h(SlimePanel, { rpc }))
      }))
    }

    return {
      inject: ['slots'],
      apply,
    }
  },
})
