import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import net from 'node:net';
import mqtt from 'mqtt';
import { actionArgs, runAction } from './actions.js';
import { AGENT_PACKAGE } from './devices.js';
import { HttpError } from './errors.js';
import { format, translate } from './i18n.js';
import { PRIVATE } from './outbound.js';

/** The first part of every topic. Another organization has its own, because both can use the same broker. */
const BASE = 'tablora';
export const baseOf = (organization) => (organization ? `${BASE}-${organization.id}` : BASE);
const DISCOVERY = 'homeassistant';

/** What Home Assistant can ask of a tablet. Whoever can write to the broker can do the same, so each can be turned off. */
export const COMMANDS = {
  screen: 'Turn the screen on and off', brightness: 'Change brightness', volume: 'Change volume', message: 'Show message', speak: 'Speak text',
  reload: 'Reload page', url: 'Change the start page', kiosk: 'Turn kiosk mode on and off', reboot: 'Restart tablet', update: 'Update the MDM app',
};

export function discoveryPayload(d, language = 'en', allowed = Object.keys(COMMANDS), base = BASE) {
  const t = `${base}/${d.id}`;
  // Only a platform: that removes the entity from Home Assistant if it was there before.
  const c = (key, platform, name, extra) => [
    key,
    Object.hasOwn(COMMANDS, key) && !allowed.includes(key) ? { platform } : { platform, name: translate(language, name), unique_id: `tablora_${d.id}_${key}`, ...extra },
  ];
  const sensor = (key, name, extra) => c(key, 'sensor', name, { value_template: `{{ value_json.${key} }}`, ...extra });
  const onoff = (key) => ({
    value_template: `{{ 'ON' if value_json.${key} else 'OFF' }}`,
    payload_on: 'ON',
    payload_off: 'OFF',
  });
  const cmd = (key) => ({ command_topic: `${t}/set/${key}` });
  const diag = { entity_category: 'diagnostic' };
  const conf = { entity_category: 'config' };
  return {
    device: {
      identifiers: [`tablora_${d.id}`],
      name: d.name,
      manufacturer: d.info.manufacturer,
      model: d.info.model,
      sw_version: d.info.versionName,
    },
    origin: { name: 'Tablora' },
    state_topic: `${t}/state`,
    availability_mode: 'all',
    availability: [{ topic: `${base}/status` }, { topic: `${t}/availability` }],
    components: Object.fromEntries([
      sensor('battery', 'Battery', { device_class: 'battery', unit_of_measurement: '%', state_class: 'measurement' }),
      sensor('batteryTemp', 'Battery temperature', {
        device_class: 'temperature', unit_of_measurement: '°C', state_class: 'measurement', ...diag,
      }),
      sensor('wifiRssi', 'Wifi signal', {
        device_class: 'signal_strength', unit_of_measurement: 'dBm', state_class: 'measurement', ...diag,
      }),
      sensor('ip', 'IP address', diag),
      c('charging', 'binary_sensor', 'Charging', { device_class: 'battery_charging', ...onoff('charging'), ...diag }),
      ...(d.config.motionEnabled ? [c('motion', 'binary_sensor', 'Motion', { device_class: 'motion', ...onoff('motion') })] : []),
      ...(d.config.proximityWake ? [c('near', 'binary_sensor', 'Proximity', { device_class: 'occupancy', ...onoff('near') })] : []),
      ...(d.config.complyEnabled ? [c('problem', 'binary_sensor', 'Not compliant', { device_class: 'problem', ...onoff('problem'), ...diag })] : []),
      c('screen', 'switch', 'Screen', { icon: 'mdi:tablet', ...onoff('screen'), ...cmd('screen') }),
      c('kiosk', 'switch', 'Kiosk mode', { icon: 'mdi:lock', ...onoff('kiosk'), ...cmd('kiosk'), ...conf }),
      c('brightness', 'number', 'Brightness', {
        icon: 'mdi:brightness-6', min: 0, max: 100, unit_of_measurement: '%',
        value_template: '{{ value_json.brightness }}', ...cmd('brightness'),
      }),
      c('volume', 'number', 'Volume', {
        icon: 'mdi:volume-high', min: 0, max: 100, unit_of_measurement: '%',
        value_template: '{{ value_json.volume }}', ...cmd('volume'),
      }),
      c('url', 'text', 'Start page', {
        icon: 'mdi:web', max: 255, value_template: '{{ value_json.url }}', ...cmd('url'), ...conf,
      }),
      c('reload', 'button', 'Reload page', { icon: 'mdi:refresh', ...cmd('reload') }),
      c('reboot', 'button', 'Restart', { device_class: 'restart', ...cmd('reboot'), ...conf }),
      c('speak', 'notify', 'Speak', { icon: 'mdi:bullhorn', ...cmd('speak') }),
      c('message', 'notify', 'Message', { icon: 'mdi:message-text', ...cmd('message') }),
      c('update', 'update', 'MDM app', {
        device_class: 'firmware', state_topic: `${t}/update`, payload_install: 'install', ...cmd('update'), ...conf,
      }),
    ]),
  };
}

export async function handleCommand(devices, store, id, key, payload) {
  const on = payload === 'ON';
  switch (key) {
    case 'screen': return runAction(devices, id, 'screen', { on });
    case 'kiosk': return devices.setConfig(id, { kiosk: on });
    case 'url': return devices.setConfig(id, { url: payload });
    case 'brightness':
    case 'volume': return runAction(devices, id, key, { value: payload });
    // On top of everything, as automations always got it.
    case 'message': return devices.messages.send(id, { ...actionArgs('message', { text: payload }), top: true }, 'Home Assistant');
    case 'speak': return runAction(devices, id, key, { text: payload });
    case 'reload':
    case 'reboot': return runAction(devices, id, key);
    case 'update': {
      const release = store.latest(AGENT_PACKAGE, true);
      if (release) return devices.install(id, release);
    }
  }
}

const TIMEOUT = 10_000;
const CERT = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME/;

/** Turns an error of the connection into something people can act on. */
export function explain(e, { host, port }) {
  const params = { host, port };
  const code = e.code ?? e.errors?.[0]?.code;
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return { msg: 'The address {host} was not found. Use the IP address of Home Assistant', params };
  if (code === 'ECONNREFUSED') return { msg: 'Nothing answers on {host} port {port}. Is the MQTT broker running?', params };
  if ([4, 5, 134, 135].includes(code)) return { msg: 'The broker refuses the user name or password', params: {} };
  if (['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'TIMEOUT'].includes(code) || /connack timeout/.test(e.message)) return { msg: 'No answer from {host} port {port}', params };
  if (code === PRIVATE) return { msg: 'This organization may not connect to addresses in the network of the server', params: {} };
  if (CERT.test(code)) return { msg: 'The certificate of the broker is not trusted: {reason}', params: { reason: e.message } };
  return { msg: 'Connecting failed: {reason}', params: { reason: e.message || String(code) } };
}

const options = (m) => ({
  host: m.host, port: m.port, protocol: m.tls ? 'mqtts' : 'mqtt', rejectUnauthorized: !m.insecure, connectTimeout: TIMEOUT,
  ...(m.user && { username: m.user, password: m.password }),
});

/** Without encryption the library makes the connection itself, so then the address has to be checked here. */
function open(m, outbound, extra) {
  const o = { ...options(m), ...extra };
  const checked = outbound?.options(m.host) || {};
  return checked.lookup && !m.tls ? new mqtt.MqttClient(() => net.connect({ host: m.host, port: m.port, ...checked }), o) : mqtt.connect({ ...o, ...checked });
}

/** Tries settings that are not saved yet: logs in, and sends itself a message to check the permissions of the user. */
export async function testMqtt(m, timeout = TIMEOUT, { outbound, base = BASE } = {}) {
  const topic = `${base}/test/${crypto.randomBytes(6).toString('hex')}`;
  let client;
  try {
    client = open(m, outbound, { reconnectPeriod: 0 });
  } catch (e) {
    const { msg, params } = explain(e, m);
    throw new HttpError(502, msg, { params });
  }
  let connected = false;
  let timer;
  try {
    await new Promise((ok, fail) => {
      timer = setTimeout(() => fail(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), timeout);
      client.on('error', fail);
      client.on('close', () => fail(Object.assign(new Error('closed'), { code: 'TIMEOUT' })));
      client.on('message', ok);
      client.on('connect', () => {
        connected = true;
        client.subscribe(topic, (e) => (e ? fail(e) : client.publish(topic, 'test')));
      });
    });
  } catch (e) {
    const { msg, params } = connected ? { msg: 'Logged in, but this user may not read and write topics under {topic}/', params: { topic: base } } : explain(e, m);
    throw new HttpError(502, msg, { params });
  } finally {
    clearTimeout(timer);
    client.end(true);
  }
}

/** Connection with Home Assistant over MQTT; follows the settings while the server runs. */
export class HomeAssistant {
  constructor(devices, store, settings, { outbound, base = BASE } = {}) {
    Object.assign(this, { devices, store, settings, outbound, base, client: null, now: null, state: 'off', error: null, since: null, seen: null, announced: new Map() });
    devices.on('change', (id) => this.publish(id));
    devices.on('reset', () => this.publishAll());
    devices.on('removed', (id) => this.client?.connected && this.forget(this.client, id));
  }

  /** Home Assistant only makes itself heard when it starts or sends a command. */
  view() {
    const { state, error, since, seen } = this;
    return { state, error, since, seen };
  }

  /** Connects, reconnects or disconnects, depending on the settings. */
  async apply() {
    const m = this.settings.all.mqtt;
    if (isDeepStrictEqual(m, this.now)) return;
    const old = this.now;
    this.now = m;
    // Leave nothing behind in Home Assistant when it is turned off or moves to another broker.
    await this.close(old && (!m.enabled || m.host !== old.host || m.port !== old.port));
    if (m.enabled && this.now === m) this.connect(m);
  }

  connect(m) {
    let client;
    try {
      client = open(m, this.outbound, { reconnectPeriod: 5000, will: { topic: `${this.base}/status`, payload: 'offline', retain: true, qos: 1 } });
    } catch (e) {
      Object.assign(this, { state: 'error', since: Date.now(), error: explain(e, m) });
      return;
    }
    const set = (state, error = null) => {
      if (this.client !== client) return;
      if (error && error.msg !== this.error?.msg) console.warn(`MQTT: ${format(error.msg, error.params)}`);
      if (state !== this.state) this.since = Date.now();
      Object.assign(this, { state, error });
    };
    this.client = client;
    set('connecting');
    client.on('connect', () => {
      if (this.client !== client) return;
      console.log('MQTT connected');
      set('connected');
      client.subscribe([`${this.base}/+/set/+`, `${DISCOVERY}/status`]);
      this.pub(client, `${this.base}/status`, 'online');
      this.publishAll();
    });
    client.on('error', (e) => set('error', explain(e, m)));
    client.on('close', () => { if (this.state !== 'error') set('error', explain({ code: 'TIMEOUT' }, m)); });
    client.on('message', (topic, buf, packet) => {
      if (this.client !== client) return;
      const payload = buf.toString();
      if (topic === `${DISCOVERY}/status`) {
        if (payload !== 'online') return;
        if (!packet.retain) this.seen = Date.now();
        return this.publishAll();
      }
      // Ignore retained commands: otherwise the tablet would restart on every reconnect.
      if (packet.retain) return;
      this.seen = Date.now();
      const [, id, , key] = topic.split('/');
      if (!m.commands.includes(key)) return console.warn(`MQTT ${key}: turned off in the settings`);
      handleCommand(this.devices, this.store, id, key, payload).catch((e) => console.warn(`MQTT ${key}: ${e.message}`));
    });
  }

  async close(remove = false) {
    const { client } = this;
    this.client = null;
    this.announced.clear();
    Object.assign(this, { state: 'off', error: null, since: null, seen: null });
    if (!client) return;
    client.on('error', () => {});
    if (client.connected) {
      if (remove) Object.keys(this.store.data.devices).forEach((id) => this.forget(client, id));
      this.pub(client, `${this.base}/status`, remove ? '' : 'offline');
      // Waits until everything has been sent, but not forever.
      await Promise.race([client.endAsync(), new Promise((r) => setTimeout(r, 3000).unref())]);
    }
    client.end(true);
  }

  pub(client, topic, value) {
    client.publish(topic, typeof value === 'string' ? value : JSON.stringify(value), { retain: true });
  }

  forget(client, id) {
    this.announced.delete(id);
    this.pub(client, `${DISCOVERY}/device/tablora_${id}/config`, '');
    for (const s of ['availability', 'state', 'update']) this.pub(client, `${this.base}/${id}/${s}`, '');
  }

  publish(id) {
    const { client } = this;
    if (!client?.connected) return;
    const d = this.devices.view(id);
    const discovery = JSON.stringify(discoveryPayload(d, this.settings.all.language, this.settings.all.mqtt.commands, this.base));
    if (this.announced.get(id) !== discovery) {
      this.pub(client, `${DISCOVERY}/device/tablora_${id}/config`, discovery);
      this.announced.set(id, discovery);
    }
    const t = `${this.base}/${id}`;
    this.pub(client, `${t}/availability`, d.online ? 'online' : 'offline');
    this.pub(client, `${t}/state`, { ...d.state, problem: !!d.compliance?.length, kiosk: d.config.kiosk, url: d.config.url.slice(0, 255) });
    this.pub(client, `${t}/update`, {
      installed_version: d.info.versionName || null,
      latest_version: d.update?.versionName || d.info.versionName || null,
    });
  }

  publishAll() {
    this.announced.clear();
    for (const id of Object.keys(this.store.data.devices)) this.publish(id);
  }
}
