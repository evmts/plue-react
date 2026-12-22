// All coordinates are in output pixels. The clip is contained so no UI is cropped.
function headline(ctx, text, x, y, width, height) {
  let lines, size
  for (size = 90; size > 16; size -= 2) {
    ctx.font = "650 " + size + "px Geist, sans-serif"
    lines = [""]
    for (const word of text.split(/\s+/)) {
      const next = (lines.at(-1) + " " + word).trim()
      if (lines.at(-1) && ctx.measureText(next).width > width) lines.push(word)
      else lines[lines.length - 1] = next
    }
    if (lines.length * size * 1.08 <= height && lines.every(l => ctx.measureText(l).width <= width)) break
  }
  lines.forEach((l,i) => ctx.fillText(l,x,y+(i-(lines.length-1)/2)*size*1.08,width))
}

// A rotating stack of offset rings makes even a copy-only cut useful.
function motif(c, t, i, size) {
  c.rotate(-0.55 + 0.13*t + i)
  for (let k = 0; k < 26; k++) {
    const p = k / 25
    const r = size * (0.24 + 0.09 * Math.sin(4*p+t))
    c.beginPath()
    c.ellipse((p-.5)*size*.44,0,r*.55,r,.6*p + .25*Math.cos(t),0,Math.PI*2)
    c.strokeStyle = "hsl(" + (165 + 83*p + i*14) + " 90% " + (76 - p*19) + "%)"
    c.lineWidth = size*.013
    c.stroke()
  }
}

export function drawFrame(c, plan, assets, seconds) {
  const { width:w, height:h, shots } = plan
  const i = shots.findIndex(s => seconds < s.end)
  const shot = shots[i]
  const t = seconds - shot.start
  const enter = 1 - (1-Math.min(1,t*2.8))**3
  const portrait = h > w, pad = portrait ? 60 : 72
  const dark = i % 2 === 0, ink = dark ? "#fafaff" : "#14162a"
  c.save()
  c.fillStyle = dark ? "#101125" : "#e7edff"
  c.fillRect(0,0,w,h)
  const x = portrait ? w/2 : w*.727, y = portrait ? h*.60 : h*.46
  const light = c.createRadialGradient(x,y,0,x,y,w*.64)
  light.addColorStop(0,dark ? "#4647ae" : "#a6bacf")
  light.addColorStop(1,"transparent")
  c.fillStyle = light
  c.fillRect(0,0,w,h)
  c.save()
  c.translate(x+42*(1-enter),y)
  const source = assets[i]
  if (source) {
    const sw = source.videoWidth || source.naturalWidth, sh = source.videoHeight || source.naturalHeight
    const z = Math.min((portrait ? 620 : 603)/sw, (portrait ? 493 : 465)/sh)
    c.shadowColor = "#05052255"
    c.shadowBlur = 34
    c.shadowOffsetY = 16
    c.drawImage(source,-sw*z/2,-sh*z/2,sw*z,sh*z)
  } else motif(c,t,i,portrait ? 550 : 600)
  c.restore()
  c.textBaseline = "middle"
  c.fillStyle = dark ? "#96f5d6" : "#4136ce"
  const top = portrait ? 116 : 74
  for (let j=0;j<3;j++) c.fillRect(pad+j*11,top-8-j*4,7,16+j*8)
  c.fillStyle = ink
  c.font = "600 30px Geist, sans-serif"
  c.fillText(plan.product, pad+50, top, w-2*pad-62)
  const mid = portrait ? 330 : 365
  c.globalAlpha = .25+.75*enter
  headline(c,shot.text,pad,mid+(1-enter)*25,portrait ? 578 : 522,portrait ? 295 : 370)
  c.globalAlpha = 1
  const bottom = h-(portrait ? 183 : 68)
  c.font = "550 21px Geist, sans-serif"
  c.fillText(shot.label.toUpperCase(),pad,bottom-36)
  c.textAlign = "right"
  c.fillText(String(i+1).padStart(2,"0")+"  /  "+String(shots.length).padStart(2,"0"),w-pad,bottom-36)
  for (const s of shots) {
    const left=pad+(w-2*pad)*s.start/plan.duration, length=(w-2*pad)*(s.end-s.start)/plan.duration-6
    c.globalAlpha=.24
    c.fillRect(left,bottom,length,5)
    c.globalAlpha=1
    c.fillRect(left,bottom,length*Math.max(0,Math.min(1,(seconds-s.start)/(s.end-s.start))),5)
  }
  c.restore()
}

