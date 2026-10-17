import { describe, expect, it, vi } from "vitest";
import { WebSerialTransport } from "@weblink/device-session";
import { DownloadSession } from "../../../../core/session/DownloadSession";
import { Esp32SerialProtocol } from "../Esp32SerialProtocol";
import type { FlashPlan } from "../../../../core/types/download";

vi.mock("../../../../features/flasher/services/flasherLogger", () => ({
  flasherLogger: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
}));

/**
 * 复刻 esptool-js 0.6.0 的 `Transport`：`connect()` 直接 `SerialPort.open()`，
 * `changeBaud()` 走 disconnect → connect。`ESPLoader.main()` 用 romBaudrate(115200)
 * 握手后切到配置波特率。
 */
vi.mock("../../esptool/loadEsptool", () => {
  class MockTransport {
    constructor(
      private readonly device: { open(options: { baudRate: number }): Promise<void>; close(): Promise<void> },
      private readonly tracing: boolean,
    ) {
      void this.tracing;
    }

    async connect(baud = 115200): Promise<void> {
      await this.device.open({ baudRate: baud });
    }

    async disconnect(): Promise<void> {
      await this.device.close();
    }
  }

  class MockESPLoader {
    constructor(private readonly options: { transport: MockTransport; baudrate: number }) {}

    async main(): Promise<string> {
      // detectChip() → connect() → transport.connect(romBaudrate)
      await this.options.transport.connect(115200);
      // changeBaud() → disconnect() → connect(configured baudrate)
      await this.options.transport.disconnect();
      await this.options.transport.connect(this.options.baudrate);
      return "ESP32-S3";
    }

    async writeFlash(): Promise<void> {
      return undefined;
    }

    async after(): Promise<void> {
      return undefined;
    }
  }

  return {
    loadEsptool: async () => ({ ESPLoader: MockESPLoader, Transport: MockTransport }),
  };
});

/** 浏览器 Web Serial：端口已打开时再次 open() 抛 InvalidStateError。 */
class FakeBrowserSerialPort {
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  readonly openLog: Array<number> = [];
  private openBaudRate: number | null = null;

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

const fakePlan: FlashPlan = { chipFamily: "esp32", segments: [] };

describe("ESP32 serial download port handover", () => {
  it("lets esptool-js open the port itself after DeviceSession.acquire() opened it", async () => {
    const port = new FakeBrowserSerialPort();
    const transport = new WebSerialTransport(port as unknown as SerialPort, 460800);
    // FlasherSession.acquire() → DeviceSession.acquire() 按配置波特率打开端口
    await transport.open();
    expect(port.openLog).toEqual([460800]);

    const protocol = new Esp32SerialProtocol(transport, { baudRate: 460800 });
    // 固件解析不在本用例范围内，聚焦 probe 阶段的串口接管
    vi.spyOn(protocol, "buildPlan").mockResolvedValue(fakePlan);

    await new DownloadSession({ transport, protocol }).run({});

    // 460800(acquire) → 115200(esptool romBaudrate) → 460800(esptool changeBaud)
    expect(port.openLog).toEqual([460800, 115200, 460800]);
  });
});
