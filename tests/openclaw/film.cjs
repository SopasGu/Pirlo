// Record only the two authenticated app surfaces on the disposable runner.
const fs = require("node:fs"), { chromium } = require("playwright")
const {owner,gateway,id}=JSON.parse(fs.readFileSync(0,"utf8"))
const dir=process.env.RUNNER_TEMP+"/film", base="http://127.0.0.1:18767", dash="http://127.0.0.1:18789"
const url=base+"/console/#grant/"+id
fs.mkdirSync(dir,{recursive:true})
async function record(){
 const browser=await chromium.launch()
 try{
  const phone={viewport:{width:390,height:844},hasTouch:true,isMobile:true,deviceScaleFactor:2}
  const chat=await browser.newPage(phone), page=await browser.newPage(phone)
  const save=async(p,n)=>{
   const text=await p.locator("body").innerText()
   if(text.includes(owner)||text.includes(gateway)||await p.locator('input[type=password]:visible').count())throw Error("Capture refused")
   await p.screenshot({path:dir+"/"+n+".png"})
  }
  await chat.route("**/*",r=>new URL(r.request().url()).origin===dash?r.continue():r.abort())
  await chat.goto(dash+"/chat?session=agent:main:main#token="+gateway)
  const link=chat.locator('a[href="'+url+'"]').first()
  await link.waitFor({state:'attached',timeout:24000})
  await link.scrollIntoViewIfNeeded()
  await chat.waitForTimeout(700)
  await save(chat,"question")
  await page.goto(await link.getAttribute("href"))
  await page.fill("#token",owner)
  await page.getByRole("button",{name:"Unlock console"}).tap()
  await page.locator(".request").waitFor()
  await page.waitForTimeout(500)
  await save(page,"request")
  await page.getByText("See details").tap()
  await page.waitForTimeout(450)
  await save(page,"details")
  await page.getByText("Hide details").tap()
  await page.evaluate(()=>window.scrollTo(0,0))
  await page.waitForTimeout(400)
  const decision=page.waitForResponse(r=>r.url().endsWith(id+"/decision"))
  await page.locator('[data-action="approve"]').tap()
  if((await decision).status()!==200)throw Error("decision failed")
  await page.waitForTimeout(550)
  await page.goto(url)
  for(let i=0;i<145;i++){
   await page.waitForTimeout(320)
   await save(page,"grant-"+String(i).padStart(3,'0'))
   const state=await page.locator("main").innerText()
   if(state.includes("Closed"))break
  }
  await page.goto(base+"/console/#activity")
  await page.getByText(/Closed/).first().waitFor({timeout:25000})
  await page.waitForTimeout(500)
  await save(page,"activity")
  await chat.reload()
  await chat.getByText(/camera is online/i).last().waitFor({timeout:24000})
  await chat.getByText(/camera is online/i).last().scrollIntoViewIfNeeded()
  await chat.waitForTimeout(600)
  await save(chat,"answer")
 }finally{await browser.close()}
}
record().catch(e=>{console.error(e.message.replaceAll(owner,"MASK").replaceAll(gateway,"MASK"));process.exitCode=1})
