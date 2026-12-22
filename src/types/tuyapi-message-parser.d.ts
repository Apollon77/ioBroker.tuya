// Typings for the internal message parser of tuyapi, which is used to decode the UDP discovery broadcasts.
// tuyapi only ships typings for its main export.
declare module 'tuyapi/lib/message-parser.js' {
    interface MessageParserOptions {
        /** 16 characters/bytes; without a key the payload is not decrypted */
        key?: string | Buffer;
        version?: number | string;
    }

    interface Packet {
        payload: Buffer | Record<string, unknown> | string | boolean | null;
        leftover: Buffer | false;
        commandByte: number;
        sequenceN: number;
        version?: string;
    }

    class MessageParser {
        constructor(options?: MessageParserOptions);
        /** Parses all packets in the buffer, throws if the buffer is not a valid packet */
        parse(buffer: Buffer): Packet[];
    }

    const CommandType: {
        readonly UDP: number;
        readonly UDP_NEW: number;
        readonly BOARDCAST_LPV34: number;
        readonly [name: string]: number;
    };

    export type { Packet };
    export { MessageParser, CommandType };
}
