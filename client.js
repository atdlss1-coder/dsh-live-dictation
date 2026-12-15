/**
 * Live dictation for the DSH composer.
 *
 * Records continuously, splits speech into phrases on natural pauses, sends
 * every phrase to the existing `speech` Remote (local Whisper by default) and
 * appends the recognized text to the current composer draft, so the user sees
 * words appear while still speaking.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-live-dictation',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { Button, IconMicrophoneOutlineRegular, IconStopFillRegular, Tooltip } =
      require('@deepseek-ai/dsh-client-ui-primitives/client')

    const NS = 'liveDictation'
    const FRAME = 1024
    const SILENCE_RMS = 0.005
    const SPEECH_RMS = 0.008
    const END_SILENCE_MS = 900
    const MIN_SPEECH_SECONDS = 0.35
    const MAX_SEGMENT_SECONDS = 22
    const PRE_ROLL_FRAMES = 5

    /** Encode mono 16 kHz float samples as the PCM16 WAV accepted by the Host. */
    function encodeWave(samples) {
      const bytes = new Uint8Array(44 + samples.length * 2)
      const view = new DataView(bytes.buffer)
      const text = (at, value) => { for (let i = 0; i < value.length; i += 1) bytes[at + i] = value.charCodeAt(i) }
      text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVE'); text(12, 'fmt ')
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
      view.setUint32(24, 16000, true); view.setUint32(28, 32000, true)
      view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data')
      view.setUint32(40, samples.length * 2, true)
      for (let i = 0; i < samples.length; i += 1) {
        const value = Math.max(-1, Math.min(1, samples[i]))
        view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true)
      }
      return bytes
    }

    function audioBase64(bytes) {
      let text = ''
      for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192))
      return btoa(text)
    }

    /** Linear resampling to the 16 kHz mono shape the recognizer expects. */
    function resample(input, fromRate, toRate) {
      if (fromRate === toRate) return input
      const length = Math.max(1, Math.floor(input.length * toRate / fromRate))
      const out = new Float32Array(length)
      const step = fromRate / toRate
      for (let i = 0; i < length; i += 1) {
        const at = i * step
        const low = Math.floor(at)
        const high = Math.min(input.length - 1, low + 1)
        const mix = at - low
        out[i] = input[low] * (1 - mix) + input[high] * mix
      }
      return out
    }

    function rmsOf(samples) {
      let sum = 0
      for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i]
      return Math.sqrt(sum / Math.max(1, samples.length))
    }

    /** Raise quiet speech to a comfortable level so recognizers see clean, audible speech. */
    function normalizeSpeech(samples) {
      let sum = 0
      let count = 0
      for (let i = 0; i < samples.length; i += 1) {
        const value = samples[i]
        if (Math.abs(value) > SILENCE_RMS) { sum += value * value; count += 1 }
      }
      if (count === 0) return samples
      const speechRms = Math.sqrt(sum / count)
      const gain = speechRms < 0.06 ? Math.min(12, 0.06 / Math.max(speechRms, 0.001)) : 1
      if (gain <= 1) return samples
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = Math.max(-1, Math.min(1, samples[i] * gain))
      }
      return samples
    }

    /** One recorder shared by every composer occurrence; the newest owner inserts text. */
    class LiveDictation {
      constructor() {
        this.remote = undefined
        this.inputActions = undefined
        this.listeners = new Set()
        this.snapshot = { phase: 'idle', note: '', level: 0 }
        this.recording = false
        this.starting = false
        this.stream = undefined
        this.context = undefined
        this.processor = undefined
        this.queue = []
        this.busy = false
        this.speaking = false
        this.preRoll = []
        this.segment = []
        this.silenceMs = 0
        this.run = 0
        this.controller = undefined
        this.inserted = false
      }

      subscribe = (listener) => {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
      }

      getSnapshot = () => this.snapshot

      set(patch) {
        const next = { ...this.snapshot, ...patch }
        this.snapshot = next
        for (const listener of this.listeners) listener()
      }

      attach(remote) { this.remote = remote }

      async start(inputActions) {
        if (this.recording || this.starting) return
        if (!this.remote || !inputActions) {
          this.set({ phase: 'error', note: 'unavailable' })
          return
        }
        this.inputActions = inputActions
        this.starting = true
        this.inserted = false
        this.run += 1
        this.controller = new AbortController()
        this.set({ phase: 'starting', note: '' })
        try {
          const media = navigator.mediaDevices
          if (!media || typeof media.getUserMedia !== 'function') throw new Error('no-media')
          const stream = await media.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
          let context
          try {
            context = new AudioContext({ sampleRate: 16000 })
          } catch (_error) {
            context = new AudioContext()
          }
          const source = context.createMediaStreamSource(stream)
          const processor = context.createScriptProcessor(FRAME, 1, 1)
          const mute = context.createGain()
          mute.gain.value = 0
          source.connect(processor)
          processor.connect(mute)
          mute.connect(context.destination)
          this.stream = stream
          this.context = context
          this.processor = processor
          this.sourceRate = context.sampleRate
          this.recording = true
          this.starting = false
          this.preRoll = []
          this.segment = []
          this.speaking = false
          this.silenceMs = 0
          processor.onaudioprocess = (event) => {
            const input = event.inputBuffer.getChannelData(0)
            this.feed(resample(new Float32Array(input), this.sourceRate, 16000))
          }
          this.set({ phase: 'listening', note: '' })
        } catch (error) {
          this.starting = false
          this.recording = false
          const name = error && error.name
          const key = name === 'NotAllowedError' || name === 'SecurityError' ? 'permission'
            : name === 'NotFoundError' || name === 'OverconstrainedError' ? 'device'
              : 'failed'
          this.set({ phase: 'error', note: key })
          this.release()
        }
      }

      stop() {
        this.recording = false
        if (this.speaking) this.flush()
        this.release()
        this.run += 1
        if (this.queue.length === 0 && !this.busy) this.set({ phase: 'idle', note: '', level: 0 })
        else this.set({ phase: 'transcribing', level: 0 })
      }

      /** Hard stop: discard the phrase in progress and any queued or in-flight transcription. */
      cancel() {
        this.run += 1
        const controller = this.controller
        this.controller = undefined
        this.recording = false
        this.starting = false
        this.speaking = false
        this.segment = []
        this.preRoll = []
        this.queue = []
        this.silenceMs = 0
        this.level = 0
        this.inserted = false
        this.release()
        if (controller) { try { controller.abort() } catch (_error) { /* ignore */ } }
        this.set({ phase: 'idle', note: '', level: 0 })
      }

      /** Whether capture, a queued phrase, or an in-flight transcription still owns the microphone. */
      active() {
        return this.starting || this.recording || this.busy || this.queue.length > 0
      }

      release() {
        try { if (this.processor) this.processor.onaudioprocess = null } catch (_error) { /* ignore */ }
        try { if (this.processor) this.processor.disconnect() } catch (_error) { /* ignore */ }
        try { if (this.stream) this.stream.getTracks().forEach(track => track.stop()) } catch (_error) { /* ignore */ }
        const context = this.context
        this.stream = undefined
        this.processor = undefined
        this.context = undefined
        if (context) { try { void context.close() } catch (_error) { /* ignore */ } }
      }

      feed(frame) {
        if (!this.recording) return
        const rms = rmsOf(frame)
        this.level = rms
        if (!this.speaking) {
          this.preRoll.push(frame)
          if (this.preRoll.length > PRE_ROLL_FRAMES) this.preRoll.shift()
          if (rms > SPEECH_RMS) {
            this.speaking = true
            this.segment = this.preRoll.slice()
            this.preRoll = []
            this.silenceMs = 0
          }
          return
        }
        this.segment.push(frame)
        const frameMs = frame.length / 16000 * 1000
        if (rms < SILENCE_RMS) this.silenceMs += frameMs
        else this.silenceMs = 0
        const durationMs = this.segment.length * frameMs
        if (this.silenceMs >= END_SILENCE_MS || durationMs >= MAX_SEGMENT_SECONDS * 1000) this.flush()
      }

      flush() {
        const frames = this.segment
        this.segment = []
        this.speaking = false
        this.silenceMs = 0
        if (frames.length === 0) return
        let length = 0
        for (const frame of frames) length += frame.length
        if (length < 16000 * MIN_SPEECH_SECONDS) return
        const merged = new Float32Array(length)
        let at = 0
        for (const frame of frames) { merged.set(frame, at); at += frame.length }
        this.queue.push(normalizeSpeech(merged))
        void this.drain()
      }

      async drain() {
        if (this.busy) return
        this.busy = true
        const run = this.run
        try {
          while (this.queue.length > 0) {
            const samples = this.queue.shift()
            this.set({ phase: 'transcribing' })
            try {
              const audio = audioBase64(encodeWave(samples))
              const signal = this.controller ? this.controller.signal : undefined
              try {
                window.__dictationAudio = audio
                const audioLog = window.__dictationAudioLog || (window.__dictationAudioLog = [])
                audioLog.push(audio)
                if (audioLog.length > 4) audioLog.splice(0, audioLog.length - 4)
              } catch (_error) { /* diagnostics are best-effort */ }
              // Local Whisper preserves word spacing and punctuation on live microphone audio;
              // the cloud recognizer can return glued words, so it is only a fallback.
              let result = await this.remote.transcribe(
                { audioBase64: audio, providerId: 'whisper-local', language: 'ru' },
                signal,
              )
              if (run !== this.run) return
              let via = 'local'
              if (!result || !result.ok) {
                via = 'cloud'
                result = await this.remote.transcribe({ audioBase64: audio }, signal)
              }
              if (run !== this.run) return
              const rawText = result && result.ok && result.value && typeof result.value.text === 'string'
                ? result.value.text
                : null
              this.debug(via, rawText)
              if (rawText !== null && rawText.trim() !== '') {
                this.insert(rawText.trim())
              }
            } catch (error) {
              if (run !== this.run) return
              this.set({ note: 'failed' })
            }
          }
        } finally {
          this.busy = false
          this.set({ phase: this.recording ? 'listening' : 'idle' })
        }
      }

      insert(text) {
        const actions = this.inputActions
        if (!actions) return
        const payload = /[.!?,;:…]$/.test(text) ? text + ' ' : text + ' '
        this.debug('insert', payload)
        try {
          if (actions.insertText(payload, actions.captureInsertion())) { this.inserted = true; return }
          if (actions.insertText(payload, actions.captureInsertion())) { this.inserted = true; return }
          this.set({ note: 'conflict' })
        } catch (_error) {
          this.set({ note: 'failed' })
        }
      }

      /** Keep the last raw recognition results in the page for diagnostics (DevTools). */
      debug(kind, text) {
        try {
          const log = window.__dictationLog || (window.__dictationLog = [])
          log.push({ t: new Date().toISOString(), kind, text })
          if (log.length > 40) log.splice(0, log.length - 40)
          document.documentElement.dataset.lastDictation = JSON.stringify({ kind, text })
        } catch (_error) { /* diagnostics are best-effort */ }
      }
    }

    function LiveDictationButton(props) {
      const { inputActions, locked, t, useInput } = props
      const engine = React.useContext(engineContext)
      const state = React.useSyncExternalStore(engine.subscribe, engine.getSnapshot, engine.getSnapshot)
      const phase = useInput ? useInput(value => value.phase) : 'plain'
      // The blue submit arrow leaves `plain`; silence the microphone before the message is sent.
      React.useEffect(() => {
        document.documentElement.dataset.liveDictationPhase = phase
        if (phase !== 'plain' && engine.active()) engine.cancel()
      }, [phase, engine])
      const active = state.phase !== 'idle' && state.phase !== 'error'
      const busy = state.phase === 'transcribing'
      const onClick = (event) => {
        event.preventDefault()
        if (active) engine.stop()
        else void engine.start(inputActions)
      }
      const label = active ? (busy ? t('transcribing') : t('stop')) : t('start')
      const icon = active ? h(IconStopFillRegular, { size: 14 }) : h(IconMicrophoneOutlineRegular, { size: 18 })
      return h(Tooltip, { label: state.note ? label + ' · ' + t(state.note) : label, side: 'top', portal: true },
        h(Button, {
          type: 'button', size: 'sm', 'aria-label': label, disabled: Boolean(locked),
          onClick, onMouseDown: event => { event.preventDefault() }, 'data-live-dictation': state.phase,
          style: active ? { display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 600 } : undefined,
        }, icon, active ? h('span', { style: { fontSize: 12, lineHeight: 1 } }, busy ? t('transcribing') : t('listening')) : null))
    }

    const engineContext = React.createContext(undefined)

    const dictionaries = {
      ru: {
        start: 'Живая диктовка',
        stop: 'Остановить диктовку',
        listening: 'Слушаю…',
        transcribing: 'Распознаю…',
        permission: 'Нет доступа к микрофону. Разрешите его в браузере и Windows.',
        device: 'Микрофон не найден. Проверьте устройство в настройках голосового ввода.',
        failed: 'Не удалось распознать фразу — попробуйте ещё раз.',
        conflict: 'Текст не вставился: поле ввода изменилось. Повторите фразу.',
        unavailable: 'Голосовой ввод DSH не подключён — включите бандл Voice input.',
      },
      en: {
        start: 'Live dictation',
        stop: 'Stop dictation',
        listening: 'Listening…',
        transcribing: 'Transcribing…',
        permission: 'Microphone access denied. Allow it in the browser and Windows.',
        device: 'No microphone found. Check the voice input device settings.',
        failed: 'Could not transcribe that phrase — try again.',
        conflict: 'The text was not inserted: the draft changed. Repeat the phrase.',
        unavailable: 'DSH voice input is not connected — enable the Voice input bundle.',
      },
    }

    return {
      inject: ['remote', 'remote.speech', 'slots', 'locale'],
      apply(ctx) {
        const engine = new LiveDictation()
        engine.attach(ctx.remote.speech)
        ctx.effect(() => () => { engine.stop(); engine.release() })
        ctx.effect(() => ctx.locale.register(NS, dictionaries))
        // Fallback for a submit that never publishes a non-plain phase: sending clears the
        // composer editor, so an emptied draft after our own insertion ends the recording.
        ctx.effect(() => {
          let timer
          const editor = () => document.querySelector('[contenteditable="true"]')
          const check = () => {
            if (!engine.active() || !engine.inserted) return
            const element = editor()
            if (element && (element.innerText || '').trim() === '') engine.cancel()
          }
          const observer = new MutationObserver(() => {
            clearTimeout(timer)
            timer = setTimeout(check, 40)
          })
          observer.observe(document.body, { subtree: true, childList: true, characterData: true })
          return () => { observer.disconnect(); clearTimeout(timer) }
        })
        // The blue submit arrow: stop the microphone on the click itself, before the draft is sent.
        ctx.effect(() => {
          const onSubmitClick = (event) => {
            const target = event.target instanceof Element
              ? event.target.closest('button, [role="button"]')
              : null
            if (!target || !engine.active()) return
            const label = target.getAttribute('aria-label') || target.getAttribute('title') || ''
            if (/отправ|send|очеред/i.test(label)) engine.cancel()
          }
          document.addEventListener('click', onSubmitClick, true)
          return () => document.removeEventListener('click', onSubmitClick, true)
        })
        ctx.slots.inject('conversation.input.left', () => {
          const dispose = ctx.slots.register({
            name: 'conversation.input.left', id: 'live-dictation', order: -20, locale: NS,
          }, props => h(engineContext.Provider, { value: engine }, h(LiveDictationButton, props)))
          return () => {
            engine.stop()
            dispose()
          }
        })
      },
    }
  },
})
