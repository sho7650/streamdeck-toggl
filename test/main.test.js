/**
 * Tests for P0: Local timer + 5-minute polling
 *
 * Uses Node's built-in test runner (node:test) — zero dependencies.
 * Loads plugin/main.js in a VM context with mocked browser globals.
 */
import { describe, it, beforeEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createContext, Script } from 'node:vm'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const mainJsPath = join(__dirname, '..', 'plugin', 'main.js')
const mainJsSource = readFileSync(mainJsPath, 'utf-8')

/**
 * Creates a sandboxed VM context with mocked browser globals,
 * evaluates plugin/main.js inside it, and returns the context
 * so tests can inspect and call plugin functions.
 */
function createPluginContext(overrides = {}) {
  const wsSent = []
  const fetchCalls = []
  let intervalCallbacks = []
  let intervalIdCounter = 1

  const ctx = {
    // Track WebSocket messages
    WebSocket: class {
      constructor() {
        this.readyState = 1
      }
      send(data) {
        wsSent.push(JSON.parse(data))
      }
    },

    // Mock fetch — records calls and returns configurable responses
    fetch: mock.fn(async (url, opts) => {
      fetchCalls.push({ url, opts })
      const body = overrides.fetchResponse?.(url, opts) ?? null
      return {
        ok: true,
        json: async () => body,
      }
    }),

    // Standard globals
    btoa: globalThis.btoa,
    JSON: globalThis.JSON,
    Date: globalThis.Date,
    Math: globalThis.Math,
    Map: globalThis.Map,
    Set: globalThis.Set,
    Error: globalThis.Error,
    Number: globalThis.Number,
    console: globalThis.console,
    Promise: globalThis.Promise,

    // Timer mocks — capture callbacks instead of actually scheduling
    setTimeout: (fn, ms) => {
      // For the polling sleep, resolve immediately in tests
      return 1
    },
    setInterval: (fn, ms) => {
      const id = intervalIdCounter++
      intervalCallbacks.push({ id, fn, ms })
      return id
    },
    clearInterval: (id) => {
      const idx = intervalCallbacks.findIndex((e) => e.id === id)
      if (idx !== -1) intervalCallbacks.splice(idx, 1)
    },

    // Test helpers (not part of plugin code)
    __test: { wsSent, fetchCalls, intervalCallbacks },
  }

  // Apply any overrides
  Object.assign(ctx, overrides.globals ?? {})

  const context = createContext(ctx)

  // Append a bridge that exposes let-scoped variables as context properties.
  // In VM, `let` declarations don't become properties of the sandbox,
  // but `Object.defineProperties(this, ...)` does the trick.
  const bridgedSource = mainJsSource + '\n' +
    'Object.defineProperties(this, {\n' +
    '  currentButtons: { get() { return currentButtons } },\n' +
    '  activeTimers: { get() { return activeTimers } },\n' +
    '  polling: { get() { return polling } },\n' +
    '  websocket: { get() { return websocket }, set(v) { websocket = v } }\n' +
    '});\n'

  const script = new Script(bridgedSource, { filename: 'main.js' })
  script.runInContext(context)

  return { context, ctx, wsSent, fetchCalls, intervalCallbacks }
}

// ─── Helper: simulate Stream Deck events ───
function simulateEvent(ctx, event, context, payload) {
  const msg = JSON.stringify({ event, context, payload })
  // The plugin registers websocket.onmessage — invoke it
  ctx.websocket?.onmessage?.({ data: msg })
}

// ─────────────────────────────────────────────
// TEST SUITE
// ─────────────────────────────────────────────

describe('P0: Local timer + 5-minute polling', () => {
  describe('Polling interval', () => {
    it('should use 300000ms (5 min) polling interval, not 5000ms', () => {
      // Verify by checking the source code contains 300000
      // (runtime verification is in initPolling's setTimeout call)
      assert.ok(
        mainJsSource.includes('300000'),
        'Expected polling interval of 300000ms in source'
      )
      assert.ok(
        !mainJsSource.includes('5000'),
        'Old 5000ms polling interval should be removed'
      )
    })
  })

  describe('activeTimers cache', () => {
    it('should have an activeTimers Map defined', () => {
      assert.ok(
        mainJsSource.includes('activeTimers'),
        'Expected activeTimers variable in source'
      )
    })

    it('should populate activeTimers after refreshButtons()', async () => {
      const entryData = {
        id: 123,
        wid: 1,
        pid: 2,
        description: 'Test',
        start: new Date().toISOString(),
      }

      const { ctx } = createPluginContext({
        fetchResponse: (url) => {
          if (url.includes('/me/time_entries/current')) return entryData
          return null
        },
      })

      // Add a button so refreshButtons has something to work with
      ctx.currentButtons.set('btn1', {
        apiToken: 'tok1',
        workspaceId: '1',
        projectId: '2',
        activity: 'Test',
        label: 'My Label',
      })

      // Call refreshButtons
      await ctx.refreshButtons()

      // Wait for async fetch to complete
      await new Promise((r) => setTimeout(r, 50))

      // activeTimers should have cached the entry for this token
      assert.ok(ctx.activeTimers instanceof Map, 'activeTimers should be a Map')
      assert.deepStrictEqual(ctx.activeTimers.get('tok1'), entryData)
    })

    it('should set activeTimers to null when no entry is running', async () => {
      const { ctx } = createPluginContext({
        fetchResponse: () => null,
      })

      ctx.currentButtons.set('btn1', {
        apiToken: 'tok1',
        workspaceId: '1',
        projectId: '2',
        activity: 'Test',
        label: 'Label',
      })

      await ctx.refreshButtons()
      await new Promise((r) => setTimeout(r, 50))

      assert.strictEqual(ctx.activeTimers.get('tok1'), null)
    })
  })

  describe('updateButtonDisplay()', () => {
    it('should exist as a function', () => {
      const { ctx } = createPluginContext()
      assert.strictEqual(typeof ctx.updateButtonDisplay, 'function')
    })

    it('should set button state ON and show elapsed time when entry matches', async () => {
      const start = new Date(Date.now() - 65000).toISOString() // 1min 5sec ago
      const { ctx, wsSent } = createPluginContext()

      // Set up a connected websocket
      ctx.websocket = new ctx.WebSocket()

      ctx.currentButtons.set('btn1', {
        apiToken: 'tok1',
        workspaceId: '1',
        projectId: '2',
        activity: 'Test',
        label: 'My Label',
      })

      ctx.activeTimers.set('tok1', {
        wid: 1,
        pid: 2,
        description: 'Test',
        start,
      })

      ctx.updateButtonDisplay()

      // Should have sent setState(0) and setTitle with elapsed time
      const stateMsg = wsSent.find(
        (m) => m.event === 'setState' && m.context === 'btn1'
      )
      assert.ok(stateMsg, 'Should send setState')
      assert.strictEqual(stateMsg.payload.state, 0, 'State should be 0 (ON)')

      const titleMsg = wsSent.find(
        (m) => m.event === 'setTitle' && m.context === 'btn1'
      )
      assert.ok(titleMsg, 'Should send setTitle')
      assert.ok(
        titleMsg.payload.title.includes('My Label'),
        'Title should contain the label'
      )
      assert.match(
        titleMsg.payload.title,
        /\d{2}:\d{2}/,
        'Title should contain elapsed time in MM:SS format'
      )
    })

    it('should set button state OFF when no entry matches', () => {
      const { ctx, wsSent } = createPluginContext()

      ctx.websocket = new ctx.WebSocket()

      ctx.currentButtons.set('btn1', {
        apiToken: 'tok1',
        workspaceId: '1',
        projectId: '2',
        activity: 'Test',
        label: 'My Label',
      })

      ctx.activeTimers.set('tok1', null) // No running entry

      ctx.updateButtonDisplay()

      const stateMsg = wsSent.find(
        (m) => m.event === 'setState' && m.context === 'btn1'
      )
      assert.ok(stateMsg)
      assert.strictEqual(stateMsg.payload.state, 1, 'State should be 1 (OFF)')

      const titleMsg = wsSent.find(
        (m) => m.event === 'setTitle' && m.context === 'btn1'
      )
      assert.ok(titleMsg)
      assert.strictEqual(titleMsg.payload.title, 'My Label')
    })

    it('should NOT call fetch (zero API calls)', () => {
      const { ctx, fetchCalls } = createPluginContext()

      ctx.websocket = new ctx.WebSocket()
      ctx.currentButtons.set('btn1', {
        apiToken: 'tok1',
        workspaceId: '1',
        projectId: '2',
        activity: 'Test',
        label: 'Label',
      })
      ctx.activeTimers.set('tok1', null)

      const beforeCount = fetchCalls.length
      ctx.updateButtonDisplay()
      assert.strictEqual(
        fetchCalls.length,
        beforeCount,
        'updateButtonDisplay must not call fetch'
      )
    })
  })

  describe('Display timer lifecycle', () => {
    it('startDisplayTimer() should register a 1-second interval', () => {
      const { ctx, intervalCallbacks } = createPluginContext()
      ctx.startDisplayTimer()

      assert.strictEqual(intervalCallbacks.length, 1)
      assert.strictEqual(intervalCallbacks[0].ms, 1000)
    })

    it('startDisplayTimer() should be idempotent', () => {
      const { ctx, intervalCallbacks } = createPluginContext()
      ctx.startDisplayTimer()
      ctx.startDisplayTimer()
      ctx.startDisplayTimer()

      assert.strictEqual(
        intervalCallbacks.length,
        1,
        'Should only create one interval even after multiple calls'
      )
    })

    it('stopDisplayTimer() should clear the interval', () => {
      const { ctx, intervalCallbacks } = createPluginContext()
      ctx.startDisplayTimer()
      assert.strictEqual(intervalCallbacks.length, 1)

      ctx.stopDisplayTimer()
      assert.strictEqual(intervalCallbacks.length, 0)
    })
  })

  describe('toggle() uses cache', () => {
    it('should read from activeTimers instead of calling getCurrentEntry()', async () => {
      const { ctx, fetchCalls } = createPluginContext({
        fetchResponse: (url) => {
          if (url.includes('/time_entries') && !url.includes('current'))
            return { id: 999, start: new Date().toISOString(), wid: 1, pid: 2, description: 'Test' }
          return null
        },
      })

      ctx.websocket = new ctx.WebSocket()

      // Pre-populate cache: no entry running
      ctx.activeTimers.set('tok1', null)
      ctx.currentButtons.set('btn1', {
        apiToken: 'tok1',
        workspaceId: '1',
        projectId: '2',
        activity: 'Test',
        label: 'Label',
        billableToggle: false,
      })

      const beforeCount = fetchCalls.length

      await ctx.toggle('btn1', {
        apiToken: 'tok1',
        workspaceId: '1',
        projectId: '2',
        activity: 'Test',
        label: 'Label',
        billableToggle: false,
      })

      // Wait for async
      await new Promise((r) => setTimeout(r, 50))

      // Should NOT have called /me/time_entries/current
      const currentEntryCalls = fetchCalls.filter((c) =>
        c.url.includes('/me/time_entries/current')
      )
      assert.strictEqual(
        currentEntryCalls.length,
        0,
        'toggle() should not call getCurrentEntry — it should use the cache'
      )

      // Should have called startEntry (POST to /time_entries)
      const startCalls = fetchCalls.filter(
        (c) => c.opts?.method === 'POST' && c.url.includes('/time_entries')
      )
      assert.ok(startCalls.length > 0, 'Should call startEntry')
    })
  })

  describe('startEntry() and stopEntry() parse response', () => {
    it('startEntry() should return parsed JSON', async () => {
      const expected = {
        id: 42,
        wid: 1,
        pid: 2,
        description: 'Test',
        start: new Date().toISOString(),
      }

      const { ctx } = createPluginContext({
        fetchResponse: () => expected,
      })

      const result = await ctx.startEntry('tok1', 'Test', '1', '2', false)
      assert.deepStrictEqual(result, expected)
    })

    it('stopEntry() should return parsed JSON', async () => {
      const expected = {
        id: 42,
        wid: 1,
        description: 'Test',
      }

      const { ctx } = createPluginContext({
        fetchResponse: () => expected,
      })

      const result = await ctx.stopEntry('tok1', 42, '1')
      assert.deepStrictEqual(result, expected)
    })
  })

  describe('removeButton() cleans activeTimers', () => {
    it('should remove apiToken from activeTimers when no buttons use it', () => {
      const { ctx } = createPluginContext()

      ctx.currentButtons.set('btn1', { apiToken: 'tok1' })
      ctx.activeTimers.set('tok1', { id: 1 })

      ctx.removeButton('btn1')

      assert.ok(
        !ctx.activeTimers.has('tok1'),
        'Should clean up activeTimers when last button with this token is removed'
      )
    })

    it('should NOT remove apiToken if other buttons still use it', () => {
      const { ctx } = createPluginContext()

      ctx.currentButtons.set('btn1', { apiToken: 'tok1' })
      ctx.currentButtons.set('btn2', { apiToken: 'tok1' })
      ctx.activeTimers.set('tok1', { id: 1 })

      ctx.removeButton('btn1')

      assert.ok(
        ctx.activeTimers.has('tok1'),
        'Should keep activeTimers entry when other buttons use the same token'
      )
    })
  })

  describe('Cold-start: toggle() before first poll', () => {
    it('should fall back to live getCurrentEntry() when cache has no entry for token', async () => {
      const runningEntry = {
        id: 77,
        wid: 1,
        pid: 2,
        description: 'External Task',
        start: new Date().toISOString(),
      }

      const { ctx, fetchCalls } = createPluginContext({
        fetchResponse: (url) => {
          if (url.includes('/me/time_entries/current')) return runningEntry
          return { id: 999 }
        },
      })

      ctx.websocket = new ctx.WebSocket()

      // Do NOT pre-populate activeTimers — simulating cold start
      ctx.currentButtons.set('btn1', {
        apiToken: 'tok1',
        workspaceId: '1',
        projectId: '2',
        activity: 'Test',
        label: 'Label',
        billableToggle: false,
      })

      await ctx.toggle('btn1', {
        apiToken: 'tok1',
        workspaceId: '1',
        projectId: '2',
        activity: 'Test',
        label: 'Label',
        billableToggle: false,
      })

      await new Promise((r) => setTimeout(r, 50))

      // Should have called getCurrentEntry (live API) since cache was empty
      const currentEntryCalls = fetchCalls.filter((c) =>
        c.url.includes('/me/time_entries/current')
      )
      assert.ok(
        currentEntryCalls.length > 0,
        'On cold start, toggle() should fall back to live getCurrentEntry()'
      )
    })
  })

  describe('Error handling in startEntry/stopEntry', () => {
    it('startEntry() should return null on HTTP error', async () => {
      const { ctx } = createPluginContext({
        fetchResponse: () => ({ message: 'too many requests' }),
        globals: {
          fetch: async (url, opts) => ({
            ok: false,
            status: 429,
            json: async () => ({ message: 'too many requests' }),
          }),
        },
      })

      const result = await ctx.startEntry('tok1', 'Test', '1', '2', false)
      assert.strictEqual(result, null, 'Should return null on HTTP error')
    })

    it('stopEntry() should return null on HTTP error', async () => {
      const { ctx } = createPluginContext({
        globals: {
          fetch: async (url, opts) => ({
            ok: false,
            status: 429,
            json: async () => ({ message: 'too many requests' }),
          }),
        },
      })

      const result = await ctx.stopEntry('tok1', 42, '1')
      assert.strictEqual(result, null, 'Should return null on HTTP error')
    })

    it('toggle() should not update cache when startEntry fails', async () => {
      const { ctx } = createPluginContext({
        globals: {
          fetch: async (url, opts) => ({
            ok: false,
            status: 500,
            json: async () => ({ message: 'server error' }),
          }),
        },
      })

      ctx.websocket = new ctx.WebSocket()

      // Cache says nothing running
      ctx.activeTimers.set('tok1', null)

      await ctx.toggle('btn1', {
        apiToken: 'tok1',
        workspaceId: '1',
        projectId: '2',
        activity: 'Test',
        label: 'Label',
        billableToggle: false,
      })

      // Cache should still be null (not an error object)
      assert.strictEqual(
        ctx.activeTimers.get('tok1'),
        null,
        'Cache should not be poisoned by error response'
      )
    })
  })
})
