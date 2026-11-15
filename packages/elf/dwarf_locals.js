// DWARF local-variable scopes and MOS location expressions. No debugger types live here.

const { DwarfGlobals } = require('elf/dwarf_globals');
const { DwarfTagIds: Tag, DwarfAttributeIds: Attr, DwarfFormCodes: Form } = require('elf/types');

class DwarfLocals extends DwarfGlobals {
    constructor(elf) {
        super(elf);
        this.rangeCache = new Map();
        this.locations = new Map();
        this.registerAddresses = new Map();
        const symbols = elf.getSection('.symtab');
        if (symbols) {
            for (let i = 0; i < symbols.getSymbolCount(); i++) {
                const symbol = symbols.getSymbol(i);
                const match = /^__rc(\d+)$/.exec(symbol.name || '');
                if (match) this.registerAddresses.set(Number(match[1]), symbol.value);
            }
        }
        this.prologues = new Map();
        const markers = elf.getSection('.debug_line')?.entries?.filter((entry) =>
            entry.prologueEnd) || [];
        for (const unit of this.units) {
            this.walk(unit, (tag) => {
                if (tag.id !== Tag.Subprogram) return;
                for (const range of this.rangesFor(tag)) {
                    const marker = markers.find((entry) => entry.address > range.address &&
                        entry.address <= range.address_end);
                    if (marker) this.prologues.set(range.address, {
                        entry: range.address, end: range.address_end, stop: marker.address
                    });
                }
            });
        }
    }

    prologueAt(pc) {
        return this.prologues.get(pc) || null;
    }

    active(tag, pc) {
        const ranges = this.rangesFor(tag);
        return ranges.length === 0 || ranges.some((range) =>
            pc >= range.address && pc <= range.address_end);
    }

    rangesFor(tag) {
        if (!this.rangeCache.has(tag)) this.rangeCache.set(tag, this.ranges(tag));
        return this.rangeCache.get(tag);
    }

    register(number, memory, cpu) {
        const registers = cpu?.cpuRegisters || cpu;
        const flags = cpu?.cpuFlags;
        if (number <= 2) return [registers?.A, registers?.X, registers?.Y][number];
        if (number === 3) return registers?.P;
        if (number === 4) return registers?.S;
        if (number === 5) return registers?.PC;
        if (number >= 0x100 && number <= 0x103) {
            const value = this.register([0, 1, 2, 4][number - 0x100], memory, cpu);
            return value == null ? null : value & 1;
        }
        if (number >= 0x200 && number <= 0x206) {
            const names = ['C', 'Z', 'I', 'D', 'B', 'V', 'N'];
            const bits = [0, 1, 2, 3, 4, 6, 7];
            return flags?.[names[number - 0x200]] ??
                (Number.isInteger(registers?.P) ? (registers.P >> bits[number - 0x200]) & 1 : null);
        }

        let rc = null;
        let width = 1;
        if (number >= 0x30000 && number < 0x30080) {
            rc = (number - 0x30000) * 2;
            width = 2;
        } else if (number >= 0x20000 && number < 0x20100) {
            rc = number - 0x20000;
        } else if (number >= 0x21000 && number < 0x21100) {
            const lowBit = this.register(0x20000 + number - 0x21000, memory, cpu);
            return lowBit == null ? null : lowBit & 1;
        } else if (number >= 0x210 && number < 0x220) {
            // Earlier LLVM-MOS and Rust-MOS DWARF used this RS register range.
            rc = (number - 0x210) * 2;
            width = 2;
        }
        if (rc == null) return null;
        const lowAddress = this.registerAddresses.get(rc);
        if (!Number.isInteger(lowAddress) || lowAddress < 0 || lowAddress >= memory.length) return null;
        if (width === 1) return memory[lowAddress];
        const highAddress = this.registerAddresses.get(rc + 1);
        if (!Number.isInteger(highAddress) || highAddress < 0 || highAddress >= memory.length) return null;
        return memory[lowAddress] | (memory[highAddress] << 8);
    }

    addressAt(tag, index) {
        const unit = this.unitOf(tag);
        const base = unit?.children?.[0]?.getAttributeValue(Attr.AddrBase);
        return this.elf.getSection('.debug_addr')?.get(index, base) ?? null;
    }

    locationExpression(tag, pc) {
        const attribute = tag.getAttribute(Attr.Location);
        if (!attribute) return this.attribute(tag, Attr.Location);
        if (Buffer.isBuffer(attribute.value)) return attribute.value;
        if (![Form.LocListX, Form.SecOffset].includes(attribute.formCode) ||
            !Number.isInteger(attribute.value)) return null;

        let entries = this.locations.get(tag);
        if (!entries) {
            entries = this.readLocationList(tag, attribute);
            this.locations.set(tag, entries);
        }
        return entries.find((entry) => pc >= entry.start && pc < entry.end)?.expression ||
            entries.find((entry) => entry.default)?.expression || null;
    }

    readLocationList(tag, attribute) {
        const section = this.elf.getSection('.debug_loclists');
        if (!section?.buffer) return [];
        const stream = section.getDeserializer();
        const unit = this.unitOf(tag);
        const root = unit?.children?.[0];
        const base = root?.getAttributeValue(Attr.LoclistsBase);
        const result = [];
        try {
            while (stream.ofs < section.bufferSize) {
                const header = stream.readDwarfUnitHeader();
                if (header.version !== 5 || header.endOfs > section.bufferSize) return [];
                stream.setFormat(header.format);
                const addressSize = stream.read8();
                const segmentSize = stream.read8();
                const count = stream.read32();
                const tableBase = stream.ofs;
                const offsetSize = header.format === 2 ? 8 : 4;
                const listBase = tableBase + count * offsetSize;
                if (segmentSize || listBase > header.endOfs) return [];

                let offset = null;
                if (attribute.formCode === Form.LocListX && base === tableBase &&
                    attribute.value >= 0 && attribute.value < count) {
                    stream.setOffset(tableBase + attribute.value * offsetSize);
                    offset = tableBase + stream.readOffs();
                } else if (attribute.formCode === Form.SecOffset &&
                    attribute.value >= listBase && attribute.value < header.endOfs) {
                    offset = attribute.value;
                }
                if (offset == null) {
                    stream.setOffset(header.endOfs);
                    continue;
                }
                if (offset < listBase || offset >= header.endOfs) return [];
                stream.setOffset(offset);
                let currentBase = root?.getAttributeValue(Attr.LowPc) || 0;
                const add = (start, end) => {
                    const size = stream.readULEB128();
                    const expression = stream.readRaw(size);
                    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start) {
                        result.push({ start, end, expression });
                    }
                };
                while (stream.ofs < header.endOfs) {
                    const kind = stream.read8();
                    if (kind === 0) return result;
                    if (kind === 1) currentBase = this.addressAt(tag, stream.readULEB128());
                    else if (kind === 2) add(this.addressAt(tag, stream.readULEB128()),
                        this.addressAt(tag, stream.readULEB128()));
                    else if (kind === 3) {
                        const start = this.addressAt(tag, stream.readULEB128());
                        const length = stream.readULEB128();
                        add(start, start == null ? null : start + length);
                    } else if (kind === 4) {
                        const start = stream.readULEB128();
                        const end = stream.readULEB128();
                        add(currentBase + start, currentBase + end);
                    } else if (kind === 5) {
                        const size = stream.readULEB128();
                        result.push({ default: true, expression: stream.readRaw(size) });
                    } else if (kind === 6) currentBase = stream.read(addressSize);
                    else if (kind === 7) add(stream.read(addressSize), stream.read(addressSize));
                    else if (kind === 8) {
                        const start = stream.read(addressSize);
                        add(start, start + stream.readULEB128());
                    } else return [];
                }
                return result;
            }
        } catch (_) {
            return [];
        }
        return result;
    }

    evaluate(expression, tag, memory, cpu, frameBase = null) {
        if (!Buffer.isBuffer(expression) || !expression.length) return null;
        let pos = 0;
        const stack = [];
        const pieces = [];
        const uleb = () => {
            let value = 0;
            let shift = 0;
            while (pos < expression.length && shift <= 49) {
                const byte = expression[pos++];
                value += (byte & 0x7f) * 2 ** shift;
                if (!(byte & 0x80)) return value;
                shift += 7;
            }
            return null;
        };
        const sleb = () => {
            let value = 0;
            let shift = 0;
            let byte;
            do {
                if (pos >= expression.length || shift > 49) return null;
                byte = expression[pos++];
                value += (byte & 0x7f) * 2 ** shift;
                shift += 7;
            } while (byte & 0x80);
            if (byte & 0x40) value -= 2 ** shift;
            return value;
        };
        while (pos < expression.length) {
            const op = expression[pos++];
            if (op >= 0x30 && op <= 0x4f) stack.push({ kind: 'address', value: op - 0x30 });
            else if (op >= 0x50 && op <= 0x6f) {
                stack.push({ kind: 'value', value: this.register(op - 0x50, memory, cpu) });
            } else if (op === 0x90) {
                stack.push({ kind: 'value', value: this.register(uleb(), memory, cpu) });
            } else if (op === 0x92) {
                const reg = uleb();
                const offset = sleb();
                const value = this.register(reg, memory, cpu);
                stack.push({ kind: 'address', value: value == null || offset == null ? null : value + offset });
            } else if (op >= 0x70 && op <= 0x8f) {
                const value = this.register(op - 0x70, memory, cpu);
                const offset = sleb();
                stack.push({ kind: 'address', value: value == null || offset == null ? null : value + offset });
            } else if (op === 0x91) {
                const offset = sleb();
                stack.push({ kind: 'address', value: frameBase == null || offset == null ? null : frameBase + offset });
            } else if (op === 0xa1) {
                stack.push({ kind: 'address', value: this.addressAt(tag, uleb()) });
            } else if (op === 0x03) {
                const size = this.unitOf(tag)?.addressSize || 2;
                if (size > 4 || pos + size > expression.length) return null;
                stack.push({ kind: 'address', value: expression.readUIntLE(pos, size) });
                pos += size;
            } else if (op === 0x23) {
                const offset = uleb();
                if (!stack.length || offset == null || stack[stack.length - 1].value == null) return null;
                stack[stack.length - 1].value += offset;
            } else if (op === 0x22 || op === 0x1c) {
                if (stack.length < 2) return null;
                const rhs = stack.pop();
                const lhs = stack.pop();
                if (lhs.value == null || rhs.value == null) return null;
                stack.push({ kind: lhs.kind, value: op === 0x22 ? lhs.value + rhs.value : lhs.value - rhs.value });
            } else if (op === 0x10 || op === 0x11) {
                stack.push({ kind: 'address', value: op === 0x10 ? uleb() : sleb() });
            } else if (op === 0x1a) {
                if (stack.length < 2) return null;
                const rhs = stack.pop();
                const lhs = stack.pop();
                if (lhs.value == null || rhs.value == null) return null;
                stack.push({ kind: lhs.kind, value: lhs.value & rhs.value });
            } else if (op === 0x93) {
                const size = uleb();
                const item = stack.pop();
                if (!item || !Number.isInteger(size) || size < 1 || size > 4 ||
                    !Number.isSafeInteger(item.value)) return null;
                const bytes = [];
                for (let i = 0; i < size; i++) {
                    if (item.kind === 'address') {
                        const address = item.value + i;
                        if (address < 0 || address >= memory.length) return null;
                        bytes.push(memory[address]);
                    } else bytes.push(Math.floor(item.value / 2 ** (8 * i)) & 0xff);
                }
                pieces.push(...bytes);
            } else if (op === 0xa8) {
                const reference = uleb();
                if (reference == null || !stack.length) return null;
                if (reference === 0) continue;
                const typeTag = this.tags.get(this.unitOf(tag).offset + reference);
                const type = this.decodeType(typeTag);
                const item = stack[stack.length - 1];
                if (!type || !Number.isInteger(item.value) ||
                    ![1, 2, 4].includes(type.byteSize)) return null;
                const bits = type.byteSize * 8;
                const modulus = 2 ** bits;
                item.value = ((item.value % modulus) + modulus) % modulus;
                if (type.encoding === 0x05 && item.value >= modulus / 2) item.value -= modulus;
            } else if (op === 0x06) {
                const address = stack.pop()?.value;
                if (!Number.isInteger(address) || address < 0 || address + 1 >= memory.length) return null;
                stack.push({ kind: 'address', value: memory[address] | (memory[address + 1] << 8) });
            } else if (op === 0x9f) {
                if (!stack.length) return null;
                stack[stack.length - 1].kind = 'value';
            } else return null;
        }
        if (pieces.length) {
            if (stack.length || pieces.length > 6) return null;
            return { kind: 'value', value: pieces.reduce((value, byte, index) =>
                value + byte * 2 ** (8 * index), 0) };
        }
        const item = stack.length === 1 ? stack[0] : null;
        return item && Number.isSafeInteger(item.value) ? item : null;
    }

    at(pc, memory, cpu) {
        if (!Number.isInteger(pc) || !memory) return [];
        const found = new Map();
        const visit = (tag, frameBase, depth) => {
            if ([Tag.Subprogram, Tag.InlinedSubroutine, Tag.LexicalBlock].includes(tag.id) &&
                !this.active(tag, pc)) return;
            if (tag.id === Tag.Subprogram || tag.id === Tag.InlinedSubroutine) {
                const frameExpression = this.attribute(tag, Attr.FrameBase);
                const resolved = this.evaluate(frameExpression, tag, memory, cpu);
                if (resolved) frameBase = resolved.value;
            }
            if (tag.id === Tag.Variable || tag.id === Tag.FormalParameter) {
                const name = this.attribute(tag, Attr.Name);
                const expression = this.locationExpression(tag, pc);
                const location = this.evaluate(expression, tag, memory, cpu, frameBase);
                if (name && location && (location.kind !== 'address' ||
                    location.value >= 0 && location.value < memory.length)) {
                    const type = this.decodeType(this.typeOf(tag));
                    if (type && (!found.has(name) || found.get(name).depth <= depth)) {
                        found.set(name, { name, type, location, depth });
                    }
                }
            }
            for (const child of tag.children || []) visit(child, frameBase, depth + 1);
        };
        for (const unit of this.units) {
            this.walk(unit, (tag) => {
                if (tag.id === Tag.Subprogram && this.rangesFor(tag).length && this.active(tag, pc)) {
                    visit(tag, null, 0);
                }
            });
        }
        return [...found.values()];
    }
}

module.exports = { DwarfLocals };
