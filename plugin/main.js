/* eslint-disable no-unused-vars, no-undef */
const togglBaseUrl = 'https://api.track.toggl.com/api/v9'

let websocket = null
let currentButtons = new Map()
let activeTimers = new Map()
let displayIntervalId = null
let polling = false

function connectElgatoStreamDeckSocket(inPort, inPluginUUID, inRegisterEvent, inInfo) {

  // Open the web socket (use 127.0.0.1 vs localhost because windows is "slow" resolving 'localhost')
  websocket = new WebSocket('ws://127.0.0.1:' + inPort)

  websocket.onopen = function () {
    // WebSocket is connected, register the plugin
    websocket.send(JSON.stringify(json = {
      event: inRegisterEvent,
      uuid: inPluginUUID
    }))
  }

  websocket.onmessage = function (evt) {
    // Received message from Stream Deck
    const jsonObj = JSON.parse(evt.data)
    const { event, context, payload } = jsonObj
    switch (event) {
      case 'keyDown':
        !payload.settings.apiToken && showAlert(context)
        !payload.settings.workspaceId && showAlert(context)
        toggle(context, payload.settings)
        break
      case 'willAppear':
        !payload.settings.apiToken && showAlert(context)
        !payload.isInMultiAction && payload.settings.apiToken && addButton(context, payload.settings)
        break
      case 'willDisappear':
        !payload.isInMultiAction && removeButton(context)
        break
      case 'didReceiveSettings': // anything could have changed, pull it, add it, and refresh.
        if (!payload.isInMultiAction) {
          removeButton(context)
          if (payload.settings.apiToken) addButton(context, payload.settings)
          refreshButtons()
        }
        break
    }
  }
}


function removeButton(context) {
  const settings = currentButtons.get(context)
  const deleted = currentButtons.delete(context)

  // Clean up activeTimers if no remaining buttons use this token
  if (deleted && settings?.apiToken) {
    const tokenStillUsed = [...currentButtons.values()].some(
      (s) => s.apiToken === settings.apiToken
    )
    if (!tokenStillUsed) {
      activeTimers.delete(settings.apiToken)
    }
  }

  return deleted
}

function addButton(context, settings) {
  currentButtons.set(context, settings)
  initPolling()
}

// Polling
async function initPolling() {
  if (polling) return

  polling = true
  startDisplayTimer()

  while (currentButtons.size > 0) { // eslint-disable-line no-unmodified-loop-condition
    refreshButtons()

    // 300s (5 min) keeps us well within Toggl's 30 req/hr user-specific limit
    await new Promise(r => setTimeout(r, 300000));
  }

  stopDisplayTimer()
  polling = false
}

function refreshButtons() {

  //Get the list of unique apiTokens
  var tokens = new Set([...currentButtons.values()].map(s=>s.apiToken))

  tokens.forEach(apiToken => {

    //Get the current entry for this token and cache it
    getCurrentEntry(apiToken).then(entryData => {
      activeTimers.set(apiToken, entryData || null)
      updateButtonDisplay()
    })
  })
}

// Updates all button displays from the activeTimers cache. Zero API calls.
function updateButtonDisplay() {
  currentButtons.forEach((settings, context) => {
    const entryData = activeTimers.get(settings.apiToken)

    if (entryData
        && entryData.wid == settings.workspaceId
        && entryData.pid == settings.projectId
        && entryData.description == settings.activity) {
      setState(context, 0)
      setTitle(context, `${formatElapsed(entryData.start)}\n\n\n${settings.label}`)
    } else {
      setState(context, 1)
      setTitle(context, settings.label)
    }
  })
}

function startDisplayTimer() {
  if (displayIntervalId != null) return
  displayIntervalId = setInterval(updateButtonDisplay, 1000)
}

function stopDisplayTimer() {
  if (displayIntervalId != null) {
    clearInterval(displayIntervalId)
    displayIntervalId = null
  }
}

function formatElapsed(startFromToggl)
{
  const elapsed = Math.floor(Date.now()/1000) - Math.floor(new Date(startFromToggl).getTime()/1000)
  return formatSeconds(elapsed)
}

function formatSeconds(seconds)
{
  if (seconds < 3600)
    return leadingZero(Math.floor(seconds/60)) + ':' + leadingZero(seconds % 60)

  return leadingZero(Math.floor(seconds/3600)) + ':' + formatSeconds(seconds % 3600)
}

function leadingZero(val)
{
  if (val < 10)
    return '0' + val
  return val
}

async function toggle(context, settings) {
  const { apiToken, activity, projectId, workspaceId, billableToggle } = settings

  // Read from cache; fall back to live API on cold start (undefined = never polled)
  const cached = activeTimers.get(apiToken)
  const entryData = cached === undefined
    ? await getCurrentEntry(apiToken)
    : cached

  if (!entryData) {
    //Not running? Start a new one
    const newEntry = await startEntry(apiToken, activity, workspaceId, projectId, billableToggle)
    if (!newEntry) return // API error — leave state unchanged
    activeTimers.set(apiToken, newEntry)
    updateButtonDisplay()
  } else if (entryData.wid == workspaceId && entryData.pid == projectId && entryData.description == activity) {
    //The one running is "this one" -- toggle to stop
    const stopped = await stopEntry(apiToken, entryData.id, workspaceId)
    if (!stopped) return // API error — leave state unchanged
    activeTimers.set(apiToken, null)
    updateButtonDisplay()
  } else {
    //Just start the new one, old one will stop, it's toggl.
    const newEntry = await startEntry(apiToken, activity, workspaceId, projectId, billableToggle)
    if (!newEntry) return // API error — leave state unchanged
    activeTimers.set(apiToken, newEntry)
    // Refresh all buttons so the old timer's button flips OFF
    refreshButtons()
  }
}

// Toggl API Helpers

async function startEntry(apiToken = isRequired(), activity = 'Time Entry created by Toggl for Stream Deck', workspaceId = 0, projectId = 0, billableToggle = false) {
  const date = new Date();
  const response = await fetch(
    `${togglBaseUrl}/workspaces/${workspaceId}/time_entries`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Basic ${btoa(`${apiToken}:api_token`)}`
    },
    body: JSON.stringify({
      start: date.toISOString().substring(0,19) + "Z",
      description: activity,
      wid: Number(workspaceId),
      pid: Number(projectId),
      billable: billableToggle,
      created_with: 'Stream Deck',
      duration: -1
    })
  })
  if (!response.ok) return null
  return await response.json()
}

async function stopEntry(apiToken = isRequired(), entryId = isRequired(), workspaceId = 0) {
  const response = await fetch(
    `${togglBaseUrl}/workspaces/${workspaceId}/time_entries/${entryId}/stop`, {
    method: 'PATCH',
    headers: {
      Authorization: `Basic ${btoa(`${apiToken}:api_token`)}`
    }
  })
  if (!response.ok) return null
  return await response.json()
}

async function getCurrentEntry(apiToken = isRequired()) {
  const response = await fetch(
    `${togglBaseUrl}/me/time_entries/current`, {
    method: 'GET',
    headers: {
      Authorization: `Basic ${btoa(`${apiToken}:api_token`)}`
    }
  })
  const data = await response.json()
  return data
}

// Set Button State (for Polling)
function setState(context = isRequired(), state = isRequired()) {
  websocket && (websocket.readyState === 1) &&
    websocket.send(JSON.stringify({
      event: 'setState',
      context: context,
      payload: {
        state: state
      }
    }))
}

// Set Button Title (for Polling)
function setTitle(context = isRequired(), title = '') {
  websocket && (websocket.readyState === 1) && websocket.send(JSON.stringify({
    event: 'setTitle',
    context: context,
    payload: {
      title: title
    }
  }))
}

function showAlert(context = isRequired()) {
  websocket && (websocket.readyState === 1) &&
    websocket.send(JSON.stringify({
      event: 'showAlert',
      context: context
    }))
}

// throw error when required argument is not supplied
const isRequired = () => {
  throw new Error('Missing required params')
}
