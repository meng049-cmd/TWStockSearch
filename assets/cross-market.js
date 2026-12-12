'use strict';
(()=>{
const finite=Number.isFinite;
const recordsOf=rows=>Array.isArray(rows)?[...rows].sort((a,b)=>a.date.localeCompare(b.date)):[];
function skewPoint(row){
 const points=Object.entries(row.iv||{}).filter(([,value])=>finite(value.skew)&&value.days>=10&&value.days<=50).sort((a,b)=>a[1].days-b[1].days);
 return points[0]?{expiry:points[0][0],...points[0][1]}:null;
}
function analyze(rows){
 const sorted=recordsOf(rows),out=[];
 for(let i=0;i<sorted.length;i++){
  const row=sorted[i],prior=sorted[i-1],history=sorted.slice(Math.max(0,i-20),i),breadth=row.breadth;
  let sellStreak=0,broadSellStreak=0,broadSellRun=true;
  for(let n=i;n>=0&&n>i-3&&sorted[n].cash<0;n--){
   sellStreak++;
   const dayBreadth=sorted[n].breadth;
   if(broadSellRun&&dayBreadth&&dayBreadth.traded&&dayBreadth.sold/dayBreadth.traded>=.55)broadSellStreak++;
   else broadSellRun=false;
  }
  const shortDelta=prior&&row.futures&&prior.futures?row.futures.sell-prior.futures.sell:null;
  const longDelta=prior&&row.futures&&prior.futures?row.futures.buy-prior.futures.buy:null;
  const putBuyerDelta=prior&&row.put&&prior.put?row.put.buy-prior.put.buy:null;
  const currentSkew=skewPoint(row),priorSkew=prior&&skewPoint(prior);
  const skewDelta=currentSkew&&priorSkew&&currentSkew.expiry===priorSkew.expiry?currentSkew.skew-priorSkew.skew:null;
  const breadthRatio=breadth&&breadth.traded?breadth.sold/breadth.traded:null;
  const averageCash=history.map(item=>Math.abs(item.cash)).filter(finite);
  const cashScale=averageCash.length?averageCash.reduce((sum,value)=>sum+value,0)/averageCash.length:0;
  const smallCash=finite(row.cash)&&cashScale>0&&Math.abs(row.cash)<=cashScale*.55;
  const netPositionDelta=finite(shortDelta)&&finite(longDelta)?longDelta-shortDelta:null;
  const positionScale=row.futures?(row.futures.buy+row.futures.sell)*.001:0;
  const putThreshold=row.put?row.put.buy*.001:0;
  let cashVote=0,futuresVote=0,optionsVote=0;
  if(broadSellStreak>=3)cashVote=-1;
  else if(prior&&prior.cash<0&&row.cash>0)cashVote=1;
  if(finite(netPositionDelta)&&Math.abs(netPositionDelta)>Math.max(100,positionScale))futuresVote=Math.sign(netPositionDelta);
  if(finite(skewDelta)&&finite(putBuyerDelta)){
   if(skewDelta>=.4&&putBuyerDelta>Math.max(50,putThreshold))optionsVote=-1;
   else if(skewDelta<=-.4&&putBuyerDelta< -Math.max(50,putThreshold))optionsVote=1;
  }
  const score=cashVote+futuresVote+optionsVote;
  const prediction=score>=2?1:score<=-2?-1:0;
  let regime='訊號分歧或資料不足';
  const putBuild=putBuyerDelta>Math.max(50,putThreshold),putEase=putBuyerDelta< -Math.max(50,putThreshold);
  const shortThreshold=row.futures?Math.max(100,row.futures.sell*.001):100;
  const shortBuild=shortDelta>shortThreshold,shortEase=shortDelta< -shortThreshold;
  if(broadSellStreak>=3&&shortBuild&&(putBuild||skewDelta>.4))regime='現貨賣超、避險增加';
  else if(broadSellStreak>=3&&shortEase&&putEase)regime='現貨賣超、避險部位回落';
  else if((row.cash>=0||smallCash)&&shortBuild&&putBuild&&skewDelta>.4)regime='現貨壓力小、避險需求升溫';
  else if(prior&&prior.cash<0&&row.cash>0&&shortEase&&skewDelta<-.4)regime='現貨轉買、避險需求回落';
  out.push({date:row.date,row,prior,breadthRatio,sellStreak,broadSellStreak,shortDelta,longDelta,netPositionDelta,putBuyerDelta,currentSkew,skewDelta,prediction,score,regime});
 }
 return out;
}
function backtest(records,stockRows){
 const stock=recordsOf(stockRows),byDate=new Map(stock.map((row,index)=>[row.date,{row,next:stock[index+1]}]));
 const trades=[];
 for(const signal of records){
  if(!signal.prediction)continue;
  const pair=byDate.get(signal.date);
  if(!pair?.next||!finite(pair.row.close)||!finite(pair.next.close)||pair.row.close===0)continue;
  const change=pair.next.close/pair.row.close-1;
  trades.push({date:signal.date,prediction:signal.prediction,change,hit:signal.prediction===Math.sign(change)});
 }
 return {trades,wins:trades.filter(trade=>trade.hit).length,winRate:trades.length?trades.filter(trade=>trade.hit).length/trades.length:null,first:trades[0]?.date,last:trades.at(-1)?.date};
}
function svgElement(name,attrs={}){const element=document.createElementNS('http://www.w3.org/2000/svg',name);for(const [key,value] of Object.entries(attrs))element.setAttribute(key,String(value));return element}
function drawTrend(host,records){
 host.replaceChildren();
 if(!records.length){host.textContent='尚無可繪製的官方三市場資料。';return}
 const width=Math.max(320,Math.floor(host.getBoundingClientRect().width)||760),height=374,left=64,right=12,top=8,bottom=20,plotWidth=width-left-right;
 const svg=svgElement('svg',{viewBox:`0 0 ${width} ${height}`,role:'img','aria-label':'最近一個月外資現貨淨額、台指期多空未平倉變化、Put 買方未平倉變化與價外 Put 相對 Call 的隱含波動率差'});
 const title=svgElement('title');title.textContent='近一個月外資三市場部位變化';svg.append(title);
 const styles=getComputedStyle(document.documentElement),colors={cash:styles.getPropertyValue('--accent').trim(),long:styles.getPropertyValue('--up').trim(),short:styles.getPropertyValue('--down').trim(),put:styles.getPropertyValue('--up').trim(),skew:styles.getPropertyValue('--accent').trim(),text:styles.getPropertyValue('--muted').trim(),grid:styles.getPropertyValue('--line').trim()};
 const x=index=>left+(records.length<2?plotWidth/2:index*plotWidth/(records.length-1));
 const panels=[
  {label:'現貨外資淨額（十億元）',series:[{name:'現貨',color:colors.cash,value:r=>finite(r.row.cash)?r.row.cash/1e9:null}]},
  {label:'期貨多／空方 OI 日變化（口）',series:[{name:'多方',color:colors.long,value:r=>r.longDelta},{name:'空方',color:colors.short,value:r=>r.shortDelta}]},
  {label:'Put 買方 OI 日變化（口）',series:[{name:'Put 買方',color:colors.put,value:r=>r.putBuyerDelta}]},
  {label:'價外 Put−Call IV 差（波動率百分點）',series:[{name:'IV 差',color:colors.skew,value:r=>r.currentSkew?.skew??null}]}
 ];
 const panelHeight=(height-top-bottom)/panels.length;
 panels.forEach((panel,panelIndex)=>{
  const y0=top+panelIndex*panelHeight,chartTop=y0+20,chartBottom=y0+panelHeight-8;
  const entries=panel.series.flatMap(series=>records.map((record,index)=>({index,value:series.value(record),color:series.color,name:series.name,date:record.date})).filter(item=>finite(item.value)));
 const values=entries.map(item=>item.value),low=Math.min(0,...values),high=Math.max(0,...values);
  const y=value=>chartBottom-(value-low)/(high-low||1)*(chartBottom-chartTop);
  const label=svgElement('text',{x:0,y:y0+13,fill:colors.text,'font-size':11});label.textContent=panel.label;svg.append(label);
  if(panel.series.length>1){let offset=0;for(const series of panel.series){const legend=svgElement('text',{x:width-right-offset,y:y0+13,fill:series.color,'font-size':11,'text-anchor':'end'});legend.textContent=series.name;svg.append(legend);offset+=series.name.length*6+12}}
  svg.append(svgElement('line',{x1:left,y1:chartBottom,x2:width-right,y2:chartBottom,stroke:colors.grid,'stroke-width':1}));
  if(low<0&&high>0)svg.append(svgElement('line',{x1:left,y1:y(0),x2:width-right,y2:y(0),stroke:colors.grid,'stroke-width':1}));
  for(const series of panel.series){
   const points=records.map((record,index)=>({index,value:series.value(record),record})).filter(item=>finite(item.value));
   if(points.length>1){const path=svgElement('path',{d:points.map((point,index)=>(index?'L':'M')+x(point.index)+' '+y(point.value)).join(' '),fill:'none',stroke:series.color,'stroke-width':1.7,'stroke-linejoin':'round'});svg.append(path)}
   points.forEach(point=>{const circle=svgElement('circle',{cx:x(point.index),cy:y(point.value),r:2.1,fill:series.color});const title=svgElement('title');title.textContent=`${point.record.date} · ${series.name} ${point.value.toLocaleString('zh-TW',{maximumFractionDigits:2})}`;circle.append(title);svg.append(circle)});
  }
  const upper=svgElement('text',{x:width-right,y:chartTop+10,fill:colors.text,'font-size':11,'text-anchor':'end'});upper.textContent=high.toLocaleString('zh-TW',{maximumFractionDigits:1});svg.append(upper);
  const lower=svgElement('text',{x:width-right,y:chartBottom-2,fill:colors.text,'font-size':11,'text-anchor':'end'});lower.textContent=low.toLocaleString('zh-TW',{maximumFractionDigits:1});svg.append(lower);
  if(panelIndex===panels.length-1){
   for(const index of [...new Set([0,Math.floor((records.length-1)/2),records.length-1])]){const date=records[index].date.slice(5);const tick=svgElement('text',{x:x(index),y:height-2,fill:colors.text,'font-size':11,'text-anchor':index===0?'start':index===records.length-1?'end':'middle'});tick.textContent=date;svg.append(tick)}
  }
 });
 host.append(svg);
}
function renderTable(host,records){
 host.replaceChildren();
 const wrapper=document.createElement('div');wrapper.className='cross-table-scroll';
 const table=document.createElement('table');table.className='cross-table';
 const headers=['日期','外資現貨淨額（十億元）','賣超檔數','期貨多方 OI Δ','期貨空方 OI Δ','Put 買方 OI Δ','Put－Call IV Δ','判讀'];
 const thead=document.createElement('thead'),heading=document.createElement('tr');
 headers.forEach(label=>{const cell=document.createElement('th');cell.textContent=label;heading.append(cell)});thead.append(heading);table.append(thead);
 const body=document.createElement('tbody');
 for(const item of records.slice(-6).reverse()){
  const row=document.createElement('tr');const values=[item.date,finite(item.row.cash)?(item.row.cash/1e9).toLocaleString('zh-TW',{maximumFractionDigits:1}):'—',item.row.breadth?`${item.row.breadth.sold}/${item.row.breadth.traded}`:'—',item.longDelta,item.shortDelta,item.putBuyerDelta,item.skewDelta,item.regime];
  values.forEach((value,index)=>{const cell=document.createElement('td');cell.textContent=finite(value)?(index>=3&&index<=6?(value>0?'+':'')+value.toLocaleString('zh-TW',{maximumFractionDigits:2}):value):value??'—';row.append(cell)});body.append(row)
 }
 table.append(body);wrapper.append(table);host.append(wrapper);
}
function render(summary,chart,table,backtestRoot,rawRows,stockRows,stockLabel){
 const records=analyze(rawRows),windowRecords=records.slice(-22);
 summary.replaceChildren();chart.replaceChildren();table.replaceChildren();backtestRoot.replaceChildren();
 if(!records.length){summary.textContent='近一個月尚無足夠官方資料。';return}
 const latest=records.at(-1),paragraph=document.createElement('p');paragraph.className='cross-regime';paragraph.textContent=`${latest.date}｜${latest.regime}`;summary.append(paragraph);
 const context=document.createElement('p');context.className='note';
 context.textContent=`資料截至 ${latest.date}。現貨外資淨額 ${finite(latest.row.cash)?(latest.row.cash/1e9).toFixed(1)+' 十億元':'資料不足'}；外資淨賣超連續 ${latest.sellStreak} 日、廣泛賣超連續 ${latest.broadSellStreak} 日，當日賣超廣度 ${finite(latest.breadthRatio)?(latest.breadthRatio*100).toFixed(0)+'%':'資料不足'}；期貨多方 OI ${finite(latest.longDelta)?(latest.longDelta>0?'+':'')+latest.longDelta.toLocaleString('zh-TW'):'資料不足'}、空方 OI ${finite(latest.shortDelta)?(latest.shortDelta>0?'+':'')+latest.shortDelta.toLocaleString('zh-TW'):'資料不足'} 口；Put 買方 OI ${finite(latest.putBuyerDelta)?(latest.putBuyerDelta>0?'+':'')+latest.putBuyerDelta.toLocaleString('zh-TW'):'資料不足'} 口；同到期價外 IV 差 ${finite(latest.currentSkew?.skew)?latest.currentSkew.skew.toFixed(2)+' 個百分點':'資料不足'}`;
 summary.append(context);
 const coverage=document.createElement('p');coverage.className='note';
 const count=selector=>windowRecords.filter(item=>selector(item)).length;
 coverage.textContent=`最近 ${windowRecords.length} 個有資料交易日的欄位完整度：現貨 ${count(item=>finite(item.row.cash))} 日，賣超廣度 ${count(item=>item.row.breadth)} 日，期貨 ${count(item=>finite(item.longDelta)&&finite(item.shortDelta))} 日，Put ${count(item=>finite(item.putBuyerDelta))} 日，IV 差 ${count(item=>finite(item.currentSkew?.skew))} 日。`;
 summary.append(coverage);
 drawTrend(chart,windowRecords);renderTable(table,records);
 const result=backtest(records,stockRows),stockHistory=recordsOf(stockRows),stockAsOf=stockHistory.at(-1)?.date,heading=document.createElement('p');heading.className='cross-regime';heading.textContent=stockLabel?`${stockLabel} · 次日方向模型回測`:'請先選取個股，再查看次日方向回測';backtestRoot.append(heading);
 const resultText=document.createElement('p');resultText.className='note';
 resultText.textContent=stockLabel?(result.trades.length?`個股行情截至 ${stockAsOf||'資料不足'}｜命中率 ${(result.winRate*100).toFixed(1)}%（${result.wins}/${result.trades.length} 次）｜${result.first} 至 ${result.last}｜只計現貨廣泛連續賣超、期貨淨部位與 Put/Call IV 差至少兩項同向的訊號。以當日收盤訊號預測下一交易日收盤方向。`:`個股行情截至 ${stockAsOf||'資料不足'}；所選股票的歷史資料與三市場訊號日期尚無可計算的次日樣本。`):'個股次日樣本會依上方目前選取的股票計算。';backtestRoot.append(resultText);
 const note=document.createElement('p');note.className='note';note.textContent='近一個月為最近 22 個有資料交易日。方向模型只計 2 項以上同向訊號，其他日期不納入命中率。此為歷史描述性回測，未扣交易成本，個股日線未做除權息還原；歷史勝率不代表未來表現。';backtestRoot.append(note);
}
window.CrossMarket=Object.freeze({analyze,backtest,render});
})();
