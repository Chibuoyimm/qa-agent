const knot = new URL('./assets/glass-knot.webp', import.meta.url).href

export function GlassKnot() {
  return <img className="glass-knot" alt="" width="1200" height="900" src={knot} draggable={false} />
}

const sculptures = {
  coverage: new URL('./assets/orbit.webp', import.meta.url).href,
  results: new URL('./assets/layers.webp', import.meta.url).href,
  connections: new URL('./assets/link.webp', import.meta.url).href,
}

export function SectionArt({ name }: { name: keyof typeof sculptures }) {
  return <img className="section-art" alt="" width="528" height="456" src={sculptures[name]} draggable={false} />
}
