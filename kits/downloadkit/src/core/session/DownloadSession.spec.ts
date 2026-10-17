import { describe, expect, it, vi } from "vitest";
import { WebSerialTransport } from "@weblink/device-session";
import { DownloadSession } from "./DownloadSession";
import type { FlasherProtocol, ProbeResult } from "../../protocols/types";
import type { FlashPlan } from "../types/download";
import type { Transport } from "../../transports/types";

const fakePlan: FlashPlan = {
  chipFamily: "esp32",
  segments: [],
};

/**
 * 模拟浏览器 Web Serial 的串口语义：端口已打开时再次 open() 抛 InvalidStateError
 * （见 https://developer.mozilla.org/en-US/docs/Web/API/SerialPort/open#exceptions）。
 * esptool-js 的 `Transport.connect()` 会直接调用 `SerialPort.open()`，因此交给它之前
 * 端口必须处于关闭状态。
 */
class FakeBrowserSerialPort {
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  private openBaudRate: number | null = null;
  /** 记录每次成功 open 的波特率，用于断言实际打开顺序。 */
  readonly openLog: number[] = [];

  get isOpen(): boolean {
    return this.openBaudRate !== null;
  }

  async open(options: { baudRate: number }): Promise<void> {
    if (this.openBaudRate !== null) {
      throw new DOMException("The port is already open.", "InvalidStateError");
    }
    this.openBaudRate = options.baudRate;
    this.readable = {} as ReadableStream<Uint8Array>;
    this.writable = {} as WritableStream<Uint8Array>;
    this.openLog.push(options.baudRate);
  }

  async close(): Promise<void> {
    this.openBaudRate = null;
    this.readable = null;
    this.writable = null;
  }
}

function createProtocol(): FlasherProtocol {
  return {
    probe: vi.fn(async () => ({ chipFamily: "stm32", chipName: "STM32" })),
    sync: vi.fn(async () => undefined),
    buildPlan: vi.fn(async () => fakePlan),
    erase: vi.fn(async () => undefined),
    write: vi.fn(async () => undefined),
  };
}

describe("DownloadSession", () => {
  it("hands over a closed transport when protocol.defersTransportOpen", async () => {
    const open = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    const transport = {
      name: "mock",
      open,
      close,
      write: vi.fn(async () => undefined),
      read: vi.fn(async () => new Uint8Array()),
    } as Transport;
    const protocol: FlasherProtocol = {
      defersTransportOpen: true,
      probe: vi.fn(async () => ({ chipFamily: "esp32", chipName: "ESP32" })),
      sync: vi.fn(async () => undefined),
      buildPlan: vi.fn(async () => fakePlan),
      erase: vi.fn(async () => undefined),
      write: vi.fn(async () => undefined),
    };
    const session = new DownloadSession({ transport, protocol });
    await session.run({});
    expect(open).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("opens the transport itself when the protocol does not defer", async () => {
    const open = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    const transport = {
      name: "mock",
      open,
      close,
      write: vi.fn(async () => undefined),
      read: vi.fn(async () => new Uint8Array()),
    } as Transport;
    const session = new DownloadSession({ transport, protocol: createProtocol() });
    await session.run({});
    expect(open).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it("leaves the port closed for esptool-js so its Transport.connect can open it", async () => {
    // 复现线上报错：DeviceSession.acquire() 已按配置波特率打开端口，
    // 随后 esptool-js 在 probe() 内再次 SerialPort.open()。
    const port = new FakeBrowserSerialPort();
    const transport = new WebSerialTransport(port as unknown as SerialPort, 460800);
    await transport.open();
    expect(port.isOpen).toBe(true);

    const protocol: FlasherProtocol = {
      defersTransportOpen: true,
      probe: vi.fn(async (): Promise<ProbeResult> => {
        // esptool-js:Transport.connect(this.romBaudrate) → SerialPort.open()
        await port.open({ baudRate: 115200 });
        return { chipFamily: "esp32", chipName: "ESP32" };
      }),
      sync: vi.fn(async () => undefined),
      buildPlan: vi.fn(async () => fakePlan),
      erase: vi.fn(async () => undefined),
      write: vi.fn(async () => undefined),
    };

    await new DownloadSession({ transport, protocol }).run({});

    expect(protocol.probe).toHaveBeenCalledTimes(1);
    expect(port.openLog).toEqual([460800, 115200]);
  });

  it("releases session resources without disconnecting selected device", async () => {
    const releaseSession = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    const transport = {
      name: "mock",
      open: vi.fn(async () => undefined),
      close,
      write: vi.fn(async () => undefined),
      read: vi.fn(async () => new Uint8Array()),
      releaseSession,
    } as Transport & { releaseSession: () => Promise<void> };
    const protocol = createProtocol();
    const session = new DownloadSession({ transport, protocol });

    await session.run({});

    expect(releaseSession).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });
});
