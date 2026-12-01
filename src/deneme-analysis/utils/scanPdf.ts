// Write a standard image-only A4 PDF using JPEG streams; no extra dependency.
export async function createScanPdf(count: number, title: string, render: (index: number) => Promise<Blob>, onProgress: (finished: number) => void) {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('PDF için en az bir sayfa ekleyin.');
  const enc = new TextEncoder();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const offsets: number[] = [0];
  let length = 0;
  const append = (value: string | Uint8Array<ArrayBuffer>) => {
    const bytes = typeof value === 'string' ? enc.encode(value) : value;
    chunks.push(bytes); length += bytes.length;
  };
  const object = (id: number, body: string, stream?: Uint8Array<ArrayBuffer>) => {
    offsets[id] = length;
    append(id + ' 0 obj\n' + body);
    if (stream) { append('\nstream\n'); append(stream); append('\nendstream'); }
    append('\nendobj\n');
  };
  append('%PDF-1.4\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R /Lang (tr) >>');
  object(2, '<< /Type /Pages /Count ' + count + ' /Kids [' + Array.from({length:count}, (_,i)=>(4+i*3)+' 0 R').join(' ') + '] >>');
  const safeTitle = Array.from(title).map(c => c.charCodeAt(0).toString(16).padStart(4,'0')).join('');
  object(3, '<< /Title <FEFF' + safeTitle + '> >>');
  for (let i=0;i<count;i++) {
    const blob = await render(i);
    if (blob.type !== 'image/jpeg') throw new Error('JPEG sayfası gerekli.');
    const bitmap = await createImageBitmap(blob);
    const iw=bitmap.width, ih=bitmap.height; bitmap.close();
    const scale=Math.min((595.28-18)/iw,(841.89-18)/ih);
    const w=iw*scale,h=ih*scale;
    const id=4+i*3;
    const bytes=new Uint8Array(await blob.arrayBuffer());
    object(id,'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /XObject << /Im0 '+(id+1)+' 0 R >> >> /Contents '+(id+2)+' 0 R >>');
    object(id+1,'<< /Type /XObject /Subtype /Image /Width '+iw+' /Height '+ih+' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length '+bytes.length+' >>',bytes);
    const commands=enc.encode('q '+w.toFixed(4)+' 0 0 '+h.toFixed(4)+' '+((595.28-w)/2).toFixed(4)+' '+((841.89-h)/2).toFixed(4)+' cm /Im0 Do Q');
    object(id+2,'<< /Length '+commands.length+' >>',commands);
    onProgress(i+1);
  }
  const xref=length;
  append('xref\n0 '+offsets.length+'\n0000000000 65535 f \n');
  for(let i=1;i<offsets.length;i++) append(String(offsets[i]).padStart(10,'0')+' 00000 n \n');
  append('trailer\n<< /Size '+offsets.length+' /Root 1 0 R /Info 3 0 R >>\nstartxref\n'+xref+'\n%%EOF\n');
  return new Blob(chunks,{type:'application/pdf'});
}
