// Tiny event bus: the server pushes live updates (new message, WhatsApp status) to the browser.
import { EventEmitter } from 'node:events'
export const bus = new EventEmitter()
bus.setMaxListeners(100)
