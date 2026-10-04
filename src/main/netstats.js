// Network byte counters (F8): the bytes received and sent so far by each real, connected network
// adapter, for system.js to turn into download and upload speeds.
//
// Uses koffi to call exactly two iphlpapi.dll functions, and nothing else:
//   GetIfTable2   the table of network interfaces (MIB_IF_TABLE2, allocated by Windows)
//   FreeMibTable  frees that table, after every call
// Of each row only numbers are read: InterfaceLuid (to tell adapters apart), Type,
// InterfaceAndOperStatusFlags, OperStatus, MediaConnectState, InOctets and OutOctets (64-bit).
// Never names, descriptions, addresses or anything else; nothing is changed. If koffi or
// iphlpapi is unavailable, readCounters() returns null.
//
// Counted: hardware interfaces that are up and connected. Not counted: loopback and tunnels, and
// virtual (non-hardware) and filter interfaces: a filter driver (e.g. the Wi-Fi's) shows the same
// counters as its adapter again, a Hyper-V switch or VPN adapter carries traffic that also
// crosses a physical adapter.

const { describeError } = require('./errors');
const { systemDll } = require('./sysdll');

const IF_TYPE_SOFTWARE_LOOPBACK = 24;
const IF_TYPE_TUNNEL = 131;
const IF_OPER_STATUS_UP = 1;
const MEDIA_CONNECT_STATE_CONNECTED = 1;
// InterfaceAndOperStatusFlags (one byte of bit fields, lowest bit first).
const FLAG_HARDWARE_INTERFACE = 0x01;
const FLAG_FILTER_INTERFACE = 0x02;

let api = null; // { koffi, GetIfTable2, FreeMibTable, rowSize, tableOffset, offsets }
let failed = false;

// Loaded on first use. The structs mirror the Windows SDK's MIB_IF_ROW2 / MIB_IF_TABLE2, so koffi
// works out the offsets and the row size (1352 bytes on x64) with the same alignment rules.
function load() {
  if (api || failed) return api;
  try {
    if (process.platform !== 'win32') throw new Error('not Windows');
    const koffi = require('koffi');
    const GUID = koffi.struct('XeniNetGuid', { data1: 'uint32', data2: 'uint16', data3: 'uint16', data4: koffi.array('uint8', 8) });
    const ROW = koffi.struct('XeniNetIfRow2', {
      InterfaceLuid: 'uint64',
      InterfaceIndex: 'uint32',
      InterfaceGuid: GUID,
      Alias: koffi.array('uint16', 257),
      Description: koffi.array('uint16', 257),
      PhysicalAddressLength: 'uint32',
      PhysicalAddress: koffi.array('uint8', 32),
      PermanentPhysicalAddress: koffi.array('uint8', 32),
      Mtu: 'uint32',
      Type: 'uint32',
      TunnelType: 'int32',
      MediaType: 'int32',
      PhysicalMediumType: 'int32',
      AccessType: 'int32',
      DirectionType: 'int32',
      InterfaceAndOperStatusFlags: 'uint8',
      OperStatus: 'int32',
      AdminStatus: 'int32',
      MediaConnectState: 'int32',
      NetworkGuid: GUID,
      ConnectionType: 'int32',
      TransmitLinkSpeed: 'uint64',
      ReceiveLinkSpeed: 'uint64',
      InOctets: 'uint64',
      InUcastPkts: 'uint64',
      InNUcastPkts: 'uint64',
      InDiscards: 'uint64',
      InErrors: 'uint64',
      InUnknownProtos: 'uint64',
      InUcastOctets: 'uint64',
      InMulticastOctets: 'uint64',
      InBroadcastOctets: 'uint64',
      OutOctets: 'uint64',
      OutUcastPkts: 'uint64',
      OutNUcastPkts: 'uint64',
      OutDiscards: 'uint64',
      OutErrors: 'uint64',
      OutUcastOctets: 'uint64',
      OutMulticastOctets: 'uint64',
      OutBroadcastOctets: 'uint64',
      OutQLen: 'uint64',
    });
    const TABLE = koffi.struct('XeniNetIfTable2', { NumEntries: 'uint32', Table: koffi.array(ROW, 1) });
    const lib = koffi.load(systemDll('iphlpapi.dll'));
    const offsets = {};
    for (const name of ['InterfaceLuid', 'Type', 'InterfaceAndOperStatusFlags', 'OperStatus', 'MediaConnectState', 'InOctets', 'OutOctets']) {
      offsets[name] = koffi.offsetof(ROW, name);
    }
    api = {
      koffi,
      // ULONG GetIfTable2(PMIB_IF_TABLE2 *Table): the table pointer comes back in the out slot.
      GetIfTable2: lib.func('__stdcall', 'GetIfTable2', 'uint32', [koffi.out(koffi.pointer('void *'))]),
      FreeMibTable: lib.func('__stdcall', 'FreeMibTable', 'void', ['void *']),
      rowSize: koffi.sizeof(ROW),
      tableOffset: koffi.offsetof(TABLE, 'Table'),
      offsets,
    };
  } catch (err) {
    failed = true;
    api = null;
    console.warn('[xeni] network counters unavailable:', describeError(err));
  }
  return api;
}

// koffi gives 64-bit values as a Number when they fit, else a BigInt.
const toNumber = (value) => (typeof value === 'bigint' ? Number(value) : value);

// The counted adapters' counters now: a Map of adapter id (its LUID, as a string) to
// { received, sent } (bytes since the adapter started), or null if they can't be read.
function readCounters() {
  const lib = load();
  if (!lib) return null;
  const { koffi, offsets, rowSize, tableOffset } = lib;
  const out = [null];
  let status;
  try {
    status = lib.GetIfTable2(out);
  } catch {
    return null;
  }
  const table = out[0];
  if (status !== 0 || !table) return null;
  try {
    const count = koffi.decode(table, 0, 'uint32');
    const adapters = new Map();
    for (let index = 0; index < count; index++) {
      const row = tableOffset + index * rowSize;
      const type = koffi.decode(table, row + offsets.Type, 'uint32');
      if (type === IF_TYPE_SOFTWARE_LOOPBACK || type === IF_TYPE_TUNNEL) continue;
      const flags = koffi.decode(table, row + offsets.InterfaceAndOperStatusFlags, 'uint8');
      if (!(flags & FLAG_HARDWARE_INTERFACE) || flags & FLAG_FILTER_INTERFACE) continue;
      if (koffi.decode(table, row + offsets.OperStatus, 'int32') !== IF_OPER_STATUS_UP) continue;
      if (koffi.decode(table, row + offsets.MediaConnectState, 'int32') !== MEDIA_CONNECT_STATE_CONNECTED) continue;
      adapters.set(String(koffi.decode(table, row + offsets.InterfaceLuid, 'uint64')), {
        received: toNumber(koffi.decode(table, row + offsets.InOctets, 'uint64')),
        sent: toNumber(koffi.decode(table, row + offsets.OutOctets, 'uint64')),
      });
    }
    return adapters;
  } catch {
    return null;
  } finally {
    try {
      lib.FreeMibTable(table);
    } catch {
      // Nothing more can be done about it.
    }
  }
}

module.exports = { readCounters };
