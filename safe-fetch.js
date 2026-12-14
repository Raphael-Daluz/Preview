const dns = require("node:dns").promises;
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const ipaddr = require("ipaddr.js");

class BlockedUrl extends Error {}

function publicAddress(address) {
  if (!ipaddr.isValid(address)) return false;
  return ipaddr.process(address).range() === "unicast";
}

async function destination(input) {
  let url;
  try { url = new URL(input); } catch { throw new BlockedUrl(); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      (url.port && url.port !== (url.protocol === "https:" ? "443" : "80"))) {
    throw new BlockedUrl();
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = net.isIP(hostname)
    ? [{ address: hostname, family: net.isIP(hostname) }]
    : await dns.lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) {
    throw new BlockedUrl();
  }
  return { url, address: addresses[0] };
}

function requestPage(url, address, signal) {
  return new Promise((resolve, reject) => {
    // Connect to the exact address we checked; a second DNS lookup could be rebound.
    const request = (url.protocol === "https:" ? https : http).get(url, {
      agent: false,
      signal,
      lookup: (_hostname, options, callback) => {
        if (options.all) callback(null, [address]);
        else callback(null, address.address, address.family);
      },
      headers: { "Accept": "text/html, text/plain", "Accept-Encoding": "identity" }
    }, (response) => {
      const status = response.statusCode;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        const location = response.headers.location;
        response.destroy();
        resolve({ status, location });
        return;
      }
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          response.destroy(new Error("Page too large"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({ status, body: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    request.on("error", reject);
  });
}

async function safeFetch(input) {
  const controller = new AbortController();
  let timer;
  // Includes DNS resolution, every redirect, and reading the response.
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Preview timed out"));
    }, 10000);
  });
  const run = async () => {
    let next = input;
    for (let hop = 0; hop <= 5; hop++) {
      const { url, address } = await destination(next);
      controller.signal.throwIfAborted();
      const response = await requestPage(url, address, controller.signal);
      if (!response.location) return response;
      next = new URL(response.location, url).href;
    }
    throw new Error("Too many redirects");
  };
  try { return await Promise.race([run(), timeout]); }
  finally { clearTimeout(timer); }
}

module.exports = { safeFetch, BlockedUrl, publicAddress, destination };
