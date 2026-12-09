import React from 'react'
import { renderToString } from 'react-dom/server'
globalThis.window = globalThis
globalThis.React = React
await import('./project/components.jsx')
await import('./project/charts.jsx')
await import('./project/report-visuals.jsx')
const mk=(id,score,rag,imp,lik,v=1)=>({id,name:id+' — risk',category:'Cat',score,rag,impact:imp,likelihood:lik,velocity:v,ce:'WEAK',hist:[score-2,score]})
const risks=[mk('TX-A',18,'R',4,4.5,3),mk('TX-B',10,'A',3,3.3),mk('TX-C',4,'G',2,2)]
const out=renderToString(<>
  <ReportRiskGauges mscore={{m:-1.5}} zscore={{z:1.8}}/>
  <ReportHeatMaps risks={risks}/>
  <ReportRegisterTable risks={risks}/>
  <ReportForecastCharts forecasts={null}/>
</>)
const pack=[{risk_ref:'TX-A',name:'a',category:'c',score:12,rag:'Amber',velocity:2,control_env:'WEAK',evidence:[{points:1.5},{points:1}]},{risk_ref:'TX-OLD',name:'old',score:5,rag:'G',evidence:[]}].map(window.riskFromEvidencePackRow)
console.log(JSON.stringify(pack.map(p=>[p.id,p.rag,p.impact,p.likelihood])))
console.log(['Risk Gauges','Severity Matrix','Risk Plane','Risk Register','TX-B'].map(k=>k+':'+out.includes(k)).join(' '), out.length)
console.log('pack heat', renderToString(<ReportHeatMaps risks={pack}/>).includes('1 risk not plotted'))
