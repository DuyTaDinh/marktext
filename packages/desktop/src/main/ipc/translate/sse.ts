/**
 * Incremental decoder for a `text/event-stream` body. Feed decoded text in
 * chunks of any size, even ones that end mid-line; each call returns the data
 * payloads of the events completed so far, multi-line data joined with '\n'.
 * Comments and fields other than `data` are ignored. Lines end at '\n' with an
 * optional '\r' before it.
 */
export class SseDecoder {
  /** Text after the last line break, waiting for the rest of its line. */
  private partialLine = ''
  /** Data lines of the event being read, dispatched at the next blank line. */
  private dataLines: string[] = []

  push(chunk: string): string[] {
    const lines = (this.partialLine + chunk).split('\n')
    this.partialLine = lines.pop() ?? ''
    const payloads: string[] = []
    for (const line of lines) {
      this.readLine(line.endsWith('\r') ? line.slice(0, -1) : line, payloads)
    }
    return payloads
  }

  /** Treats the end of the body as the end of the last line and event. */
  end(): string[] {
    const payloads: string[] = []
    if (this.partialLine) this.readLine(this.partialLine.replace(/\r$/, ''), payloads)
    this.partialLine = ''
    this.readLine('', payloads)
    return payloads
  }

  private readLine(line: string, payloads: string[]): void {
    if (line === '') {
      if (this.dataLines.length > 0) payloads.push(this.dataLines.join('\n'))
      this.dataLines = []
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const name = colon === -1 ? line : line.slice(0, colon)
    if (name !== 'data') return
    const value = colon === -1 ? '' : line.slice(colon + 1)
    this.dataLines.push(value.startsWith(' ') ? value.slice(1) : value)
  }
}
