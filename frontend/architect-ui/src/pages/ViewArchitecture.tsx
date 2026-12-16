import { useState, useEffect, useRef, lazy, Suspense } from 'react'
import { useParams, Link } from 'react-router-dom'
import { getArchitecture, generateCfn } from '../api/client'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import mermaid from 'mermaid'
import { sanitizeSvg } from '../lib/sanitize-svg'
import { linkifyServices } from '../components/ServiceLinker'
import SafeSvg from '../components/SafeSvg'

// Lazy so @react-pdf/renderer is code-split out of the main bundle.
const ExportPdfButton = lazy(() => import('../components/ExportPdfButton'))

// securityLevel:'strict' keeps mermaid from emitting inline event
// handlers / <script> from diagram source. htmlLabels:false makes
// mermaid draw node and edge labels as SVG <text> instead of HTML
// inside <foreignObject>, so the rendered SVG contains no HTML at all.
// The diagram text is LLM-generated from an untrusted customer workload
// description, so we also DOMPurify the rendered SVG with an SVG-only
// profile before injecting it (see sanitizeSvg), defense in depth
// against a stored-XSS path.
mermaid.initialize({
  startOnLoad: false,
  theme: 'dark',
  securityLevel: 'strict',
  htmlLabels: false,
})

// The process_workload prompt asks the model for six numbered sections.
// The stored `architecture` markdown holds all of them; we split it into the
// tabbed views. The ARCHITECTURE DIAGRAM section is dropped here (the mermaid
// diagram renders in its own section above) and COST ESTIMATE is shown from
// the separately-extracted `costEstimate` field.
type SectionKey =
  | 'ARCHITECTURE DIAGRAM'
  | 'ARCHITECTURE REVIEW'
  | 'COMPLIANCE CHECK'
  | 'ARCHITECTURE DESCRIPTION'
  | 'CFN PARAMETERS'
  | 'COST ESTIMATE'

function splitSections(md: string): Record<string, string> {
  // Section headers arrive as markdown headings whose text matches the
  // numbered prompt items (e.g. "## 2. COMPLIANCE CHECK" or
  // "### COMPLIANCE CHECK"). Match a heading line, then capture until the
  // next heading of the same-or-higher level.
  const out: Record<string, string> = {}
  if (!md) return out
  const re = /^#{1,4}\s*(?:\d+\.\s*)?([A-Z][A-Z /&-]{3,})\s*$/gm
  const marks: { title: string; start: number; bodyStart: number }[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(md)) !== null) {
    marks.push({
      title: m[1].trim(),
      start: m.index,
      bodyStart: m.index + m[0].length,
    })
  }
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1].start : md.length
    out[marks[i].title] = md.slice(marks[i].bodyStart, end).trim()
  }
  return out
}

// Map a canonical tab title to whatever heading variants the model emitted.
function pickSection(sections: Record<string, string>, aliases: string[]): string {
  for (const a of aliases) {
    const hit = Object.keys(sections).find(k => k.includes(a))
    if (hit && sections[hit]) return sections[hit]
  }
  return ''
}

export default function ViewArchitecture() {
  const { requestId } = useParams<{ requestId: string }>()
  const [data, setData] = useState<any>(null)
  const [cfnData, setCfnData] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [cfnLoading, setCfnLoading] = useState(false)
  const [error, setError] = useState('')
  const [diagramSvg, setDiagramSvg] = useState('')
  const [showRequest, setShowRequest] = useState(false)
  const [diagramModal, setDiagramModal] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [activeTab, setActiveTab] = useState<SectionKey>('ARCHITECTURE DIAGRAM')
  const modalContentRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!diagramModal) { setZoom(1); return }
    const el = modalContentRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        setZoom(z => Math.min(5, Math.max(0.2, z - e.deltaY * 0.005)))
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [diagramModal])

  useEffect(() => {
    if (!requestId) return
    const poll = async () => {
      try {
        const result = await getArchitecture(requestId)
        setData(result)
        // Hydrate cfnData if CFN already generated
        if (result.cfnStatus === 'COMPLETED' && result.cfnUrl) {
          setCfnData({
            cfnStatus: 'COMPLETED',
            downloadUrl: result.cfnUrl,
            consoleDeployUrl: result.consoleUrl,
            templatePreview: result.cfnPreview,
          })
        } else if (result.cfnStatus === 'GENERATING') {
          setCfnLoading(true)
          const pollCfn = async () => {
            const r = await generateCfn(requestId)
            if (r.cfnStatus === 'COMPLETED') {
              setCfnData(r)
              setCfnLoading(false)
            } else if (r.cfnStatus === 'FAILED') {
              setError(r.cfnError || 'CFN generation failed')
              setCfnLoading(false)
            } else {
              setTimeout(pollCfn, 5000)
            }
          }
          setTimeout(pollCfn, 3000)
        }
        if (result.status === 'PROCESSING') {
          setTimeout(poll, 3000)
        } else {
          setLoading(false)
        }
      } catch (err: any) {
        setError(err.message)
        setLoading(false)
      }
    }
    poll()
  }, [requestId])

  useEffect(() => {
    if (!data?.mermaidDiagram) return
    const render = async () => {
      try {
        let diagram = data.mermaidDiagram
          .replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{1F900}-\u{1F9FF}]/gu, '')
          .replace(/\n\(/g, ' (')
          .replace(/\n&/g, ' &')
        const { svg } = await mermaid.render('arch-' + Date.now(), diagram)
        // Sanitize before it reaches dangerouslySetInnerHTML.
        setDiagramSvg(sanitizeSvg(svg))
      } catch (e) {
        console.warn('Mermaid render failed:', e)
      }
    }
    render()
  }, [data?.mermaidDiagram])

  const handleGenerateCfn = async () => {
    if (!requestId) return
    setCfnLoading(true)
    setError('')
    try {
      const result = await generateCfn(requestId)
      if (result.cfnStatus === 'COMPLETED') {
        setCfnData(result)
        setCfnLoading(false)
        return
      }
      const pollCfn = async () => {
        const r = await generateCfn(requestId)
        if (r.cfnStatus === 'COMPLETED') {
          setCfnData(r)
          setCfnLoading(false)
        } else if (r.cfnStatus === 'FAILED') {
          setError(r.cfnError || 'CFN generation failed')
          setCfnLoading(false)
        } else {
          setTimeout(pollCfn, 5000)
        }
      }
      setTimeout(pollCfn, 5000)
    } catch (err: any) {
      setError(err.message)
      setCfnLoading(false)
    }
  }

  const archText = data?.architecture?.replace(/```mermaid[\s\S]*?```/g, '').trim() || ''

  // Split the architecture markdown into the prompt's numbered sections and
  // map them onto the tab set. Cost comes from the extracted costEstimate;
  // the diagram section is intentionally excluded (rendered separately).
  const sections = splitSections(archText)
  const md = (v: string) => (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        p: ({ children }) => <p>{typeof children === 'string' ? linkifyServices(children) : children}</p>,
        li: ({ children }) => <li>{typeof children === 'string' ? linkifyServices(children) : children}</li>,
        td: ({ children }) => <td>{typeof children === 'string' ? linkifyServices(children) : children}</td>,
      }}
    >{v}</ReactMarkdown>
  )

  // ARCHITECTURE DIAGRAM is the rendered SVG, not markdown, handled
  // specially below. The rest come from the split architecture markdown /
  // extracted cost estimate.
  const tabContent: Record<SectionKey, string> = {
    'ARCHITECTURE DIAGRAM': diagramSvg,
    'ARCHITECTURE REVIEW': pickSection(sections, ['ARCHITECTURE REVIEW']),
    'COMPLIANCE CHECK': pickSection(sections, ['COMPLIANCE CHECK', 'COMPLIANCE']),
    'ARCHITECTURE DESCRIPTION': pickSection(sections, ['ARCHITECTURE DESCRIPTION']),
    'CFN PARAMETERS': pickSection(sections, ['CLOUDFORMATION PARAMETERS', 'CFN PARAMETERS', 'PARAMETERS']),
    'COST ESTIMATE': data?.costEstimate || pickSection(sections, ['COST ESTIMATE', 'COST']),
  }
  const tabOrder: SectionKey[] = [
    'ARCHITECTURE DIAGRAM', 'ARCHITECTURE REVIEW', 'ARCHITECTURE DESCRIPTION',
    'CFN PARAMETERS', 'COMPLIANCE CHECK', 'COST ESTIMATE',
  ]
  // Mixed-case display labels ("CFN" stays uppercase as an acronym).
  const tabLabel: Record<SectionKey, string> = {
    'ARCHITECTURE DIAGRAM': 'Architecture Diagram',
    'ARCHITECTURE REVIEW': 'Architecture Review',
    'COMPLIANCE CHECK': 'Compliance Check',
    'ARCHITECTURE DESCRIPTION': 'Architecture Description',
    'CFN PARAMETERS': 'CFN Parameters',
    'COST ESTIMATE': 'Cost Estimate',
  }
  // If the model didn't emit clean section headers, fall back to showing the
  // whole architecture body under the first markdown tab so nothing is lost.
  const hasSections = tabOrder.some(t => tabContent[t])
  const active = tabContent[activeTab] ? activeTab
    : (tabOrder.find(t => tabContent[t]) || 'ARCHITECTURE DIAGRAM')

  return (
    <>
      <div className="container">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
          <Link to="/" className="back-link" style={{ marginBottom: 0 }}>← Workloads</Link>
          {data?.status === 'COMPLETED' && archText && (
            <Suspense fallback={<button className="btn" style={{ background: 'var(--primary-2)', color: '#fff' }} disabled><span className="spinner" />Loading PDF...</button>}>
              <ExportPdfButton
                workloadName={data.workloadName || 'Architecture Review'}
                customerName={data.customerName}
                createdAt={data.createdAt}
                architecture={archText}
                workloadDescription={data.workloadDescription}
              />
            </Suspense>
          )}
        </div>

        <div className="page-header">
          <h2>{data?.workloadName || 'Architecture Review'}</h2>
          {data?.customerName && <p className="hint" style={{ margin: 0 }}>{data.customerName}</p>}

          {data?.workloadDescription && (
            <>
              <div
                className="markdown-body"
                style={{
                  marginTop: 14,
                  ...(showRequest ? {} : {
                    display: '-webkit-box',
                    WebkitLineClamp: 3,
                    WebkitBoxOrient: 'vertical' as const,
                    overflow: 'hidden',
                  }),
                }}
              >
                {md(data.workloadDescription)}
              </div>
              <button
                type="button"
                onClick={() => setShowRequest(r => !r)}
                style={{
                  background: 'none', border: 'none', padding: 0, marginTop: 8,
                  color: 'var(--accent)', font: 'inherit', fontSize: 13,
                  fontWeight: 600, cursor: 'pointer',
                }}
              >
                {showRequest ? '▲ Show less' : '▼ Show more'}
              </button>
            </>
          )}

          {loading && (
            <p style={{ marginTop: 16, marginBottom: 0 }}>
              <span className="spinner" />Analyzing workload against policies... This may take 1-2 minutes.
            </p>
          )}
          {error && <p style={{ color: 'var(--error)', marginTop: 16, marginBottom: 0 }}>{error}</p>}
        </div>

        {diagramModal && (
          <div className="diagram-modal-overlay" onClick={() => setDiagramModal(false)}>
            <div className="diagram-modal" onClick={e => e.stopPropagation()}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <button onClick={() => setZoom(z => Math.min(5, z + 0.25))} style={{ padding: '4px 12px', fontSize: 16 }}>+</button>
                  <span style={{ fontSize: 14, color: '#ccc', minWidth: 50, textAlign: 'center' }}>{Math.round(zoom * 100)}%</span>
                  <button onClick={() => setZoom(z => Math.max(0.2, z - 0.25))} style={{ padding: '4px 12px', fontSize: 16 }}>−</button>
                  <button onClick={() => setZoom(1)} style={{ padding: '4px 12px', fontSize: 13 }}>Reset</button>
                  <span style={{ fontSize: 13, color: '#777', marginLeft: 8 }}>Ctrl+Scroll to zoom · Click backdrop to close</span>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button onClick={() => {
                    const blob = new Blob([diagramSvg], { type: 'image/svg+xml' })
                    const a = document.createElement('a')
                    a.href = URL.createObjectURL(blob)
                    a.download = 'architecture-diagram.svg'
                    a.click()
                  }} style={{ padding: '6px 14px', fontSize: 13 }}>⬇ SVG</button>
                  <button onClick={() => setDiagramModal(false)} style={{ padding: '6px 14px', fontSize: 13 }}>✕ Close</button>
                </div>
              </div>
              <div className="diagram-modal-content" ref={modalContentRef}>
                <SafeSvg
                  svg={diagramSvg}
                  style={{ width: `${zoom * 100}%`, transition: 'width 0.1s' }}
                />
              </div>
            </div>
          </div>
        )}

        {(archText || diagramSvg) && (
          <div className="card">
            {hasSections ? (
              <>
                <div className="tabs">
                  {tabOrder.filter(t => tabContent[t]).map(t => (
                    <button
                      key={t}
                      type="button"
                      className={`tab ${active === t ? 'active' : ''}`}
                      onClick={() => setActiveTab(t)}
                    >{tabLabel[t]}</button>
                  ))}
                </div>
                {active === 'ARCHITECTURE DIAGRAM' ? (
                  <>
                    <p style={{ fontSize: 13, color: '#999', margin: '0 0 8px' }}>Click diagram to enlarge</p>
                    <div className="diagram-container" style={{ cursor: 'pointer' }}
                      onClick={() => setDiagramModal(true)}>
                      <SafeSvg svg={diagramSvg} />
                    </div>
                  </>
                ) : (
                  <>
                    {active === 'COST ESTIMATE' && (data.monthlyCost || data.yearlyCost) && (
                      <div style={{ display: 'flex', gap: 24, marginBottom: 16 }}>
                        {data.monthlyCost && (
                          <div style={{ background: 'var(--code-bg)', padding: '12px 20px', borderRadius: 8 }}>
                            <div style={{ fontSize: 13, color: 'var(--muted)' }}>Monthly</div>
                            <div style={{ fontSize: 24, fontWeight: 700, color: 'var(--accent)' }}>{data.monthlyCost}</div>
                          </div>
                        )}
                        {data.yearlyCost && (
                          <div style={{ background: 'var(--code-bg)', padding: '12px 20px', borderRadius: 8 }}>
                            <div style={{ fontSize: 13, color: 'var(--muted)' }}>Annual</div>
                            <div style={{ fontSize: 24, fontWeight: 700, color: 'var(--accent)' }}>{data.yearlyCost}</div>
                          </div>
                        )}
                      </div>
                    )}
                    <div className="markdown-body">{md(tabContent[active])}</div>
                  </>
                )}
              </>
            ) : (
              <div className="markdown-body">{md(archText)}</div>
            )}
          </div>
        )}

        {data?.status === 'COMPLETED' && !cfnData && (
          <div className="card">
            <h2>Deploy This Architecture</h2>
            <p className="hint">Generate a CloudFormation template from this architecture for 1-click deployment.</p>
            <button className="btn btn-success" onClick={handleGenerateCfn} disabled={cfnLoading}>
              {cfnLoading && <span className="spinner" />}
              {cfnLoading ? 'Generating Template (~2 min)...' : 'Generate CloudFormation Template'}
            </button>
          </div>
        )}

        {cfnData && (
          <div className="card">
            <h2>CloudFormation Template Ready</h2>
            <div className="actions">
              <a className="btn btn-success" href={cfnData.consoleDeployUrl} target="_blank" rel="noreferrer">
                🚀 Deploy to AWS Console
              </a>
              <a className="btn btn-secondary" href={cfnData.downloadUrl} target="_blank" rel="noreferrer">
                ⬇ Download Template
              </a>
            </div>
            {cfnData.templatePreview && (
              <details style={{ marginTop: 20 }}>
                <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 14 }}>Template Preview</summary>
                <pre className="code-block">{cfnData.templatePreview}</pre>
              </details>
            )}
          </div>
        )}
      </div>
    </>
  )
}
