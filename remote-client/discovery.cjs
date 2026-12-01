const { randomBytes } = require("node:crypto");
const { createSocket } = require("node:dgram");
const { networkInterfaces } = require("node:os");
const { serverOrigin } = require("./server-address.cjs");

const discoveryPort = 38943;
const number = ip => ip.split(".").reduce((value, part) => (value << 8) | Number(part), 0);
const ipv4 = value => [24, 16, 8, 0].map(bits => (value >>> bits) & 255).join(".");

function discoverSchedulers() {
  const networks = Object.values(networkInterfaces()).flat().filter(network => {
    if (!network || network.internal || network.family !== "IPv4" || number(network.netmask) === 0) return false;
    try { serverOrigin(network.address); return true; } catch { return false; }
  });
  return Promise.all(networks.map(scanNetwork)).then(results =>
    [...new Map(results.flat().map(item => [item.address, item])).values()]
      .sort((a, b) => a.name.localeCompare(b.name) || a.address.localeCompare(b.address))
  );
}

function scanNetwork(network) {
  return new Promise(resolve => {
    const socket = createSocket("udp4");
    const probe = randomBytes(16).toString("hex");
    const request = Buffer.from("twc-discover:" + probe);
    const results = new Map();
    const mask = number(network.netmask);
    const subnet = number(network.address) & mask;
    const broadcast = ipv4(subnet | ~mask);
    const finish = () => {
      clearTimeout(timeout);
      clearTimeout(retry);
      socket.close();
      resolve([...results.values()]);
    };
    const timeout = setTimeout(finish, 1500);
    let retry;
    socket.once("error", finish);
    socket.on("message", (message, peer) => {
      if (peer.port !== discoveryPort || (number(peer.address) & mask) !== subnet || message.length > 512 || results.size >= 32) return;
      try {
        const data = JSON.parse(message);
        if (data.probe !== probe || data.address !== peer.address || typeof data.name !== "string" ||
            !data.name.trim() || data.name.length > 100 || !Number.isInteger(data.port)) return;
        const address = serverOrigin(data.address + ":" + data.port);
        results.set(address, { address, name: data.name });
      } catch { /* Ignore malformed replies. */ }
    });
    socket.bind(0, network.address, () => {
      try { socket.setBroadcast(true); } catch { finish(); return; }
      const send = () => socket.send(request, discoveryPort, broadcast, () => {});
      send();
      retry = setTimeout(send, 500);
    });
  });
}

module.exports = { discoverSchedulers };
