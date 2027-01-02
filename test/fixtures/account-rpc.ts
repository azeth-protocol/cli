import { vi } from 'vitest';
import {
  HttpRequestError, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, erc20Abi, isAddressEqual, keccak256, numberToHex, parseTransaction,
  recoverTransactionAddress, type Abi, type AbiEvent, type Hex,
} from 'viem';
import { entryPoint07Abi, entryPoint07Address } from 'viem/account-abstraction';
import {
  AzethAccountAbi, AzethFactoryAbi, BridgeModuleAbi, GuardianExecutorAbi, LimitsModuleAbi, PaymentAgreementModuleAbi, TradeModuleAbi, TrustRegistryModuleAbi,
} from '@azeth/common/abis';
import { ACCOUNT, ADDRESSES, TRADE_MODULE, accountChain, type ChainState } from '../../../sdk/test/fixtures/account-chain.js';

// The chain of the SDK's tests behind `fetch`: it answers JSON-RPC requests. So the commands, the SDK and viem run as they are, and only the network is
// replaced.

type Request = { id: number; method: string; params: unknown[] };
type CallParams = { from?: Hex; to: Hex; data?: Hex; value?: Hex };

/** What a contract at an address understands. */
function abiOf(address: Hex): Abi {
  const at = (other: string): boolean => isAddressEqual(address, other as Hex);
  if (at(ADDRESSES.factory)) return AzethFactoryAbi as Abi;
  if (at(ADDRESSES.limitsModule)) return LimitsModuleAbi as Abi;
  if (at(ADDRESSES.guardianExecutor)) return GuardianExecutorAbi as Abi;
  if (at(ADDRESSES.bridgeModule)) return BridgeModuleAbi as Abi;
  if (at(ADDRESSES.paymentAgreementModule)) return PaymentAgreementModuleAbi as Abi;
  if (at(ADDRESSES.trustRegistryModule)) return TrustRegistryModuleAbi as Abi;
  if (at(TRADE_MODULE)) return TradeModuleAbi as Abi;
  if (at(entryPoint07Address)) return entryPoint07Abi as Abi;
  return [...AzethAccountAbi, ...erc20Abi] as Abi;
}

export function serveAccountChain(overrides: Partial<ChainState> = {}, network: { chainId?: number } = {}) {
  const chain = accountChain(overrides);
  const { publicClient, state } = chain;
  const methods: string[] = [];
  const urls = new Set<string>();
  const receipts = new Map<Hex, unknown>();
  const sent: { from: Hex; to: Hex; data: Hex; value: bigint }[] = [];

  async function call({ from, to, data = '0x', value }: CallParams): Promise<Hex> {
    const abi = abiOf(to);
    let decoded: { functionName: string; args?: readonly unknown[] } | undefined;
    try { decoded = decodeFunctionData({ abi, data }); } catch { /* a function this contract does not have */ }
    const item = decoded && abi.find((i) => i.type === 'function' && i.name === decoded.functionName);
    if (decoded && item && 'stateMutability' in item && (item.stateMutability === 'view' || item.stateMutability === 'pure')) {
      const result = await publicClient.readContract({ address: to, functionName: decoded.functionName, args: decoded.args ?? [] });
      return encodeFunctionResult({ abi, functionName: decoded.functionName, result });
    }
    const answer = await publicClient.call({ ...(from ? { account: from } : {}), to, data, value: BigInt(value ?? 0) });
    return (answer.data as Hex | undefined) ?? '0x';
  }

  const rawLogs = () => state.logs.map((log) => {
    const abi = GuardianExecutorAbi as Abi;
    const event = abi.find((i): i is AbiEvent => i.type === 'event' && i.name === log.eventName)!;
    const rest = event.inputs.filter((i) => !i.indexed);
    return {
      address: log.address, topics: encodeEventTopics({ abi, eventName: log.eventName, args: log.args }) as Hex[], data: encodeAbiParameters(rest, rest.map((i) => log.args[i.name!])),
      blockNumber: numberToHex(log.blockNumber), blockHash: keccak256('0x01'), transactionHash: keccak256('0x02'), transactionIndex: '0x0', logIndex: '0x0', removed: false,
    };
  });

  async function answer(method: string, params: unknown[]): Promise<unknown> {
    switch (method) {
      case 'eth_chainId': return numberToHex(network.chainId ?? 84532);
      case 'eth_call': return call(params[0] as CallParams);
      case 'eth_getCode': return (await publicClient.getCode({ address: params[0] as Hex })) ?? '0x';
      case 'eth_getStorageAt': return publicClient.getStorageAt({ address: params[0] as Hex, slot: params[1] as Hex });
      case 'eth_getBalance': return numberToHex(await publicClient.getBalance({ address: params[0] as Hex }));
      case 'eth_blockNumber': return numberToHex(state.block);
      case 'eth_getBlockByNumber': {
        const block = await publicClient.getBlock(params[0] === 'latest' ? {} : { blockNumber: BigInt(params[0] as Hex) });
        return { number: numberToHex(block.number), timestamp: numberToHex(block.timestamp), baseFeePerGas: '0x1', transactions: [], hash: keccak256('0x01') };
      }
      case 'eth_getLogs': {
        const { address, topics, fromBlock, toBlock } = params[0] as { address: Hex | Hex[]; topics: (Hex | null)[]; fromBlock: Hex; toBlock: Hex };
        return rawLogs().filter((log) => [address].flat().some((a) => isAddressEqual(a, log.address)) && BigInt(log.blockNumber) >= BigInt(fromBlock) && BigInt(log.blockNumber) <= BigInt(toBlock)
          && topics.every((topic, i) => topic === null || topic.toLowerCase() === log.topics[i]?.toLowerCase()));
      }
      case 'eth_getTransactionCount': return '0x0';
      case 'eth_estimateGas': return '0x30d40';
      case 'eth_gasPrice': case 'eth_maxPriorityFeePerGas': return '0x1';
      case 'eth_sendRawTransaction': {
        const raw = params[0] as Hex;
        const tx = parseTransaction(raw);
        const data = tx.data ?? '0x';
        sent.push({ from: await recoverTransactionAddress({ serializedTransaction: raw as never }), to: tx.to!, data, value: tx.value ?? 0n });
        const hash = keccak256(raw);
        const logs = (state.onSend({ to: tx.to!, data }) ?? []).map((log, i) => ({ ...log, blockNumber: '0x1', blockHash: keccak256('0x01'), transactionHash: hash, transactionIndex: '0x0', logIndex: numberToHex(i), removed: false }));
        receipts.set(hash, { status: '0x1', logs, transactionHash: hash, blockNumber: '0x1', blockHash: keccak256('0x01'), transactionIndex: '0x0', gasUsed: '0x1', cumulativeGasUsed: '0x1', effectiveGasPrice: '0x1', from: ACCOUNT, to: tx.to, contractAddress: null, logsBloom: '0x', type: '0x2' });
        return hash;
      }
      case 'eth_getTransactionReceipt': return receipts.get(params[0] as Hex) ?? null;
      default: throw Object.assign(new Error('the method does not exist'), { code: -32601 });
    }
  }

  async function reply({ id, method, params }: Request): Promise<unknown> {
    methods.push(method);
    try {
      return { jsonrpc: '2.0', id, result: await answer(method, params ?? []) };
    } catch (err) {
      if (err instanceof HttpRequestError) throw err;
      const { data, message, code = 3 } = err as Error & { data?: Hex; code?: number };
      return { jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } };
    }
  }

  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: { body?: string }) => {
    urls.add(String(url));
    // The Azeth server, which has no relay here
    if (String(url).includes('/api/v1/')) return Response.json({ error: { message: 'The relay is not configured.' } }, { status: 503 });
    const body = JSON.parse(init?.body ?? '{}') as Request | Request[];
    try {
      return Response.json(Array.isArray(body) ? await Promise.all(body.map(reply)) : await reply(body));
    } catch {
      return new Response('down', { status: 503 });
    }
  }));
  return { ...chain, sent, methods, urls };
}

export type ServedChain = ReturnType<typeof serveAccountChain>;
