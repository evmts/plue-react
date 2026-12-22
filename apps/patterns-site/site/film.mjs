import { drawFrame } from "./film-frame.mjs"

export function editBrief(input, start) {
  const data = JSON.parse(input.value)
  const editor = document.createElement("div")
  editor.className = "film-editor"
  const fields = [data.product,...data.captions].map((value,i) => {
    const label = document.createElement("label")
    label.textContent = i === 0 ? "Product" : i === 1 ? "Opening" : i === data.captions.length ? "Closing" : "Shot " + (i-1)
    const field = document.createElement("input")
    field.maxLength = i ? 52 : 24
    field.value = value
    label.append(field)
    editor.append(label)
    return field
  })
  editor.oninput = () => {
    input.value = JSON.stringify({product:fields[0].value,captions:fields.slice(1).map(f => f.value)})
  }
  input.previousElementSibling.hidden = input.hidden = true
  input.after(editor)
  start.textContent = "Build cut"
  input.removeAttribute("autofocus")
}

function loadMedia(node, url, signal) {
  return new Promise((resolve,reject) => {
    const fail=()=>reject(Error("Can’t decode that file. Try a PNG, JPEG or a browser-compatible video."))
    const timer=setTimeout(fail,15000)
    const finish=fn=>()=>{clearTimeout(timer); signal.removeEventListener("abort",cancel); fn()}
    const cancel=finish(()=>reject(signal.reason))
    signal.addEventListener("abort",cancel,{once:true})
    node.onerror=finish(fail)
    node[node.tagName==="VIDEO" ? "onloadeddata" : "onload"]=finish(resolve)
    node.src=url
  })
}

async function encode(canvas, plan, assets, signal, update) {
  const mime = ["video/mp4;codecs=avc1.42001f","video/webm;codecs=vp8","video/webm"].find(t=>globalThis.MediaRecorder?.isTypeSupported(t))
  if (!mime || !canvas.captureStream) throw Error("This browser cannot record video. Try Chrome or download the cut list.")
  const ctx=canvas.getContext("2d")
  const videos=assets.filter(a=>a?.tagName==="VIDEO")
  const stream=canvas.captureStream(30)
  let recorder
  try {
    recorder=new MediaRecorder(stream,{mimeType:mime,videoBitsPerSecond:5000000})
    const parts=[]
    recorder.ondataavailable=e=>{if(e.data.size) parts.push(e.data)}
    const result=await new Promise((resolve,reject)=>{
      let frame, current
      function stop(error) {
        cancelAnimationFrame(frame)
        signal.removeEventListener("abort",cancel)
        document.removeEventListener("visibilitychange",visibility)
        if(error) reject(error)
        if(recorder.state!=="inactive") recorder.stop()
      }
      const cancel=()=>stop(signal.reason)
      const visibility=()=>{if(document.hidden) stop(Error("Keep this tab visible while rendering. Please render again."))}
      recorder.onerror=()=>stop(Error("Video encoder failed. Try a different browser."))
      recorder.onstop=()=>parts.length ? resolve(new Blob(parts,{type:mime.split(";")[0]})) : reject(Error("The encoder returned no frames."))
      signal.throwIfAborted()
      if(document.hidden) return reject(Error("Keep the tab visible to render."))
      recorder.start()
      signal.addEventListener("abort",cancel,{once:true})
      document.addEventListener("visibilitychange",visibility)
      const start=performance.now()
      function tick() {
        try {
          const t=(performance.now()-start)/1000
          if(t>=plan.duration) return stop()
          const scene=plan.shots.findIndex(s=>s.end>t)
          if(scene!==current) {
            current=scene
            for(const v of videos) v.pause()
            const v=assets[scene]
            if(v?.tagName==="VIDEO") {
              v.currentTime=0
              v.play().catch(()=>{ if(current===scene && recorder.state==="recording") stop(Error("Cannot play this clip. Try another recording.")) })
            }
          }
          drawFrame(ctx,plan,assets,t)
          update(Math.floor(t))
          frame=requestAnimationFrame(tick)
        } catch(e) { stop(e) }
      }
      tick()
    })
    return result
  } finally {
    for(const track of stream.getTracks()) track.stop()
    for(const video of videos) video.pause()
  }
}

export function showFilm(container, plan, id) {
  // The Cloud receipt is external data. Bound it before allocating the canvas.
  const vertical = id === "social-video"
  if (plan?.id !== id || plan.width !== (vertical ? 720 : 1280) || plan.height !== (vertical ? 1280 : 720)
      || !Number.isInteger(plan.duration) || plan.duration < 1 || plan.duration >= 60
      || typeof plan.product !== "string" || typeof plan.vtt !== "string"
      || !Array.isArray(plan.shots) || plan.shots.at(-1)?.end !== plan.duration
      || plan.shots.some((s,i) => s.start !== (i ? plan.shots[i-1].end : 0) ||
        !Number.isInteger(s.end) || s.start >= s.end || typeof s.text !== "string" || typeof s.label !== "string")) {
    throw Error("The host returned an invalid cut list. Rebuild it in this browser.")
  }
  const session=new AbortController()
  const assets=[], urls=new Set()
  let job, active=0, output
  const url=blob=>{const u=URL.createObjectURL(blob);urls.add(u);return u}
  const release=u=>{if(urls.delete(u)) URL.revokeObjectURL(u)}
  container.innerHTML=`<div class="film">
    <div class="film-title"><strong>Review cut</strong><span></span></div>
    <canvas aria-label="Selected shot"></canvas><video preload="auto" controls playsinline hidden></video>
    <div class="film-actions"><button class="btn primary" data-render>Render video</button>
    <a class="btn" data-movie hidden></a><a class="btn" data-vtt>Captions</a><a class="btn" data-json>Cut list</a></div>
    <p class="muted" role="status">Add a screenshot or clip to any shot. Media stays on this device. Clips start at zero, play silently and hold their last frame.</p>
    <div class="film-shots"></div></div>`
  const get=s=>container.querySelector(s)
  const canvas=get("canvas"), player=get("video"), note=get("p"), link=get("[data-movie]"), render=get("[data-render]")
  canvas.width=plan.width
  canvas.height=plan.height
  get(".film-title span").textContent=plan.width+" × "+plan.height+"  /  "+plan.duration+"s"
  const download=(a,src,ext)=>{a.href=src;a.download=plan.id+"."+ext}
  download(get("[data-vtt]"),url(new Blob([plan.vtt],{type:"text/vtt"})),"vtt")
  download(get("[data-json]"),url(new Blob([JSON.stringify(plan,null,2)],{type:"application/json"})),"json")
  const controls=get(".film-shots")
  function preview(index) {
    active=index
    player.pause()
    player.hidden=true
    canvas.hidden=false
    for (const [i,el] of [...controls.children].entries()) el.firstChild.setAttribute("aria-pressed",String(index===i))
    drawFrame(canvas.getContext("2d"),plan,assets,plan.shots[index].start+.75)
  }
  function clearOutput() {
    player.pause()
    player.removeAttribute("src")
    player.load()
    link.hidden=true
    link.removeAttribute("href")
    if(output) release(output)
    output=undefined
  }
  function lock(on) {
    for(const el of controls.querySelectorAll("button,input")) el.disabled=on
  }
  plan.shots.forEach((s,i)=>{
    const row=document.createElement("div")
    const shot=document.createElement("button")
    shot.textContent=s.start+"–"+s.end+"s · "+s.text
    shot.onclick=()=>preview(i)
    const file=document.createElement("input")
    file.type="file"
    file.accept="image/png,image/jpeg,image/webp,video/mp4,video/webm,video/quicktime"
    file.setAttribute("aria-label","Media for "+s.label)
    const remove=document.createElement("button")
    remove.textContent="Clear"
    remove.hidden=true
    function clear() {
      if(assets[i]) { release(assets[i].src); assets[i]=null }
      remove.hidden=true
      clearOutput()
      preview(i)
    }
    remove.onclick=()=>{file.value="";clear()}
    file.onchange=async()=>{
      const source=file.files[0]
      clear()
      if(!source) return
      if(!file.accept.split(",").includes(source.type) || source.size>200*1024*1024) {
        file.value=""
        note.textContent="Choose a PNG, JPEG, WebP or compatible video under 200 MB."
        return
      }
      lock(true)
      render.disabled=true
      const media=document.createElement(source.type.startsWith("video/")?"video":"img")
      if (media.tagName === 'VIDEO') {
        media.preload='auto'
        media.muted=media.playsInline=true
      }
      const src=url(source)
      try {
        await loadMedia(media,src,session.signal)
        session.signal.throwIfAborted()
        assets[i]=media
        remove.hidden=false
        preview(i)
        note.textContent="Media added locally. Check for sensitive details before sharing."
      } catch(error) {
        release(src)
        file.value=""
        note.textContent=error.message
      } finally { lock(false); render.disabled=false }
    }
    row.append(shot,file,remove)
    controls.append(row)
  })
  preview(0)
  render.onclick=async()=>{
    if(job) return job.abort()
    job=new AbortController()
    clearOutput()
    preview(0)
    lock(true)
    render.textContent="Cancel"
    try {
      const result=await encode(canvas,plan,assets,job.signal,n=>{
        note.textContent="Rendering locally · "+n+" / "+plan.duration+"s · Keep this tab visible."
      })
      session.signal.throwIfAborted()
      output=url(result)
      const ext=result.type==="video/mp4"?"mp4":"webm"
      download(link,output,ext)
      link.textContent="Save "+ext.toUpperCase()
      link.hidden=false
      canvas.hidden=true
      player.src=output
      player.hidden=false
      note.textContent="Ready for review. Check text, timing and footage before sharing."
    } catch(error) {
      note.textContent=job.signal.aborted ? "Render canceled." : error.message
      preview(active)
    } finally {
      job=undefined
      lock(false)
      render.textContent="Render video"
    }
  }
  return ()=>{
    job?.abort()
    session.abort()
    clearOutput()
    for(const u of urls) release(u)
    container.replaceChildren()
  }
}

