// Resolve global variable DIEs into debugger-independent DWARF records.

const { DwarfTagIds: Tag, DwarfAttributeIds: Attr, DwarfFormCodes: Form } = require('elf/types');

const DW_OP_ADDR = 0x03;
const DW_OP_ADDRX = 0xa1;

class DwarfGlobals {
    constructor(elf) {
        this.elf = elf;
        this.units = elf.getSection('.debug_info')?.entries || [];
        this.tags = new Map();
        for (const unit of this.units) {
            this.walk(unit, (tag) => this.tags.set(tag.offset, tag));
        }
    }

    walk(item, fn) {
        for (const child of item.children || []) {
            fn(child);
            this.walk(child, fn);
        }
    }

    unitOf(tag) {
        let item = tag;
        while (item && item.offset != null && item.id != null) item = item.parent;
        return item;
    }

    reference(tag, attr) {
        const attribute = tag.getAttribute(attr);
        if (!attribute || attribute.value == null) return null;
        const unit = this.unitOf(tag);
        if (!unit) return null;
        const absolute = attribute.formCode === Form.RefAddr;
        return this.tags.get((absolute ? 0 : unit.offset) + attribute.value) || null;
    }

    attribute(tag, attr, visited = new Set()) {
        if (!tag || visited.has(tag)) return null;
        visited.add(tag);
        const value = tag.getAttributeValue(attr);
        if (value != null) return value;
        return this.attribute(this.reference(tag, Attr.Specification) ||
            this.reference(tag, Attr.AbstractOrigin), attr, visited);
    }

    typeOf(tag) {
        if (!tag) return null;
        let ref = this.reference(tag, Attr.Type);
        if (ref) return ref;
        const specification = this.reference(tag, Attr.Specification) ||
            this.reference(tag, Attr.AbstractOrigin);
        return specification ? this.typeOf(specification) : null;
    }

    decodeType(tag, depth = 0, visited = new Set()) {
        if (!tag || depth > 4 || visited.has(tag)) return null;
        visited = new Set(visited);
        visited.add(tag);

        const byteSize = this.attribute(tag, Attr.ByteSize) || 0;
        const name = this.attribute(tag, Attr.Name) || null;
        const result = { kind: 'unknown', name, byteSize };

        if ([Tag.ConstType, Tag.VolatileType, Tag.RestrictType, Tag.Typedef].includes(tag.id)) {
            const inner = this.decodeType(this.typeOf(tag), depth + 1, visited);
            if (!inner) return result;
            return { ...inner, name: name || inner.name };
        }

        if (tag.id === Tag.BaseType || tag.id === Tag.EnumerationType) {
            result.kind = tag.id === Tag.BaseType ? 'base' : 'enum';
            result.encoding = this.attribute(tag, Attr.Encoding);
        } else if (tag.id === Tag.StructureType || tag.id === Tag.ClassType || tag.id === Tag.UnionType) {
            result.kind = tag.id === Tag.UnionType ? 'union' : 'struct';
            result.members = [];
            for (const member of tag.children || []) {
                if (member.id !== Tag.Member) continue;
                const offset = this.attribute(member, Attr.DataMemberLocation);
                const memberName = this.attribute(member, Attr.Name);
                if (!memberName || (tag.id !== Tag.UnionType && !Number.isInteger(offset))) continue;
                const memberType = this.decodeType(this.typeOf(member), depth + 1, visited);
                if (!memberType) continue;
                result.members.push({ name: memberName, offset: offset || 0, type: memberType });
            }
        } else if (tag.id === Tag.ArrayType) {
            const element = this.decodeType(this.typeOf(tag), depth + 1, visited);
            if (!element) return result;
            const range = (tag.children || []).find((child) => child.id === Tag.SubrangeType);
            const explicitCount = range ? this.attribute(range, Attr.Count) : null;
            const upper = range ? this.attribute(range, Attr.UpperBound) : null;
            const lower = range ? this.attribute(range, Attr.LowerBound) : null;
            const count = Number.isInteger(explicitCount) ? explicitCount :
                Number.isInteger(upper) ? upper - (lower || 0) + 1 : null;
            result.kind = 'array';
            result.elementType = element;
            result.count = count;
            result.name = name || element.name;
        } else if (tag.id === Tag.PointerType || tag.id === Tag.ReferenceType) {
            result.kind = 'pointer';
            result.byteSize = byteSize || this.unitOf(tag)?.addressSize || 0;
            result.targetType = this.decodeType(this.typeOf(tag), depth + 1, visited);
        }
        return result;
    }

    location(tag) {
        const expression = this.attribute(tag, Attr.Location);
        if (!Buffer.isBuffer(expression) || !expression.length) return null;
        if (expression[0] === DW_OP_ADDRX) {
            let index = 0;
            let shift = 0;
            let pos = 1;
            while (pos < expression.length) {
                const byte = expression[pos++];
                index += (byte & 0x7f) * (2 ** shift);
                if (!(byte & 0x80)) break;
                shift += 7;
            }
            if (pos !== expression.length) return null;
            const unit = this.unitOf(tag);
            const base = unit?.children?.[0]?.getAttributeValue(Attr.AddrBase);
            return this.elf.getSection('.debug_addr')?.get(index, base) ?? null;
        }
        if (expression[0] === DW_OP_ADDR) {
            const size = this.unitOf(tag)?.addressSize || 2;
            if (expression.length !== size + 1 || size > 4) return null;
            return expression.readUIntLE(1, size);
        }
        return null;
    }

    scope(tag) {
        const declaration = this.reference(tag, Attr.Specification) || tag;
        const parts = [];
        for (let parent = declaration.parent; parent && parent.id != null; parent = parent.parent) {
            if ([Tag.ClassType, Tag.StructureType, Tag.Namespace, Tag.Module].includes(parent.id)) {
                const name = parent.getAttributeValue(Attr.Name);
                if (name) parts.unshift(name);
            }
        }
        return parts.join('::');
    }

    functionNames() {
        const names = new Map();
        for (const unit of this.units) {
            this.walk(unit, (tag) => {
                if (tag.id !== Tag.Subprogram) return;
                const linkageName = this.attribute(tag, Attr.LinkageName);
                const name = this.attribute(tag, Attr.Name);
                if (!linkageName || !name) return;
                const scope = this.scope(tag);
                names.set(linkageName, scope ? scope + '::' + name : name);
            });
        }
        return names;
    }

    ranges(tag) {
        const low = tag.getAttributeValue(Attr.LowPc);
        const highAttribute = tag.getAttribute(Attr.HighPc);
        if (Number.isInteger(low) && highAttribute?.value != null) {
            const absolute = [Form.Address, Form.AddrX, Form.AddrX1, Form.AddrX2,
                Form.AddrX3, Form.AddrX4].includes(highAttribute.formCode);
            const end = absolute ? highAttribute.value : low + highAttribute.value;
            return end > low ? [{ address: low, address_end: end - 1 }] : [];
        }

        const rangeAttribute = tag.getAttribute(Attr.Ranges);
        const section = this.elf.getSection('.debug_rnglists');
        if (!section?.buffer || rangeAttribute?.value == null) return [];
        try {
            const stream = section.getDeserializer();
            const unit = this.unitOf(tag);
            const root = unit?.children?.[0];
            const base = root?.getAttributeValue(Attr.RnglistsBase);
            const addressBase = root?.getAttributeValue(Attr.AddrBase);
            const addressTable = this.elf.getSection('.debug_addr');
            let listOffset = null;
            let addressSize = unit?.addressSize || 4;
            let contributionEnd = section.bufferSize;

            while (stream.ofs < section.bufferSize) {
                const header = stream.readDwarfUnitHeader();
                if (header.version !== 5 || header.endOfs > section.bufferSize) return [];
                stream.setFormat(header.format);
                const size = stream.read8();
                const segmentSize = stream.read8();
                const count = stream.read32();
                const tableBase = stream.ofs;
                const offsetSize = header.format === 2 ? 8 : 4;
                const listBase = tableBase + count * offsetSize;
                if (segmentSize !== 0 || listBase > header.endOfs) return [];

                if (rangeAttribute.formCode === Form.RngListX && base === tableBase) {
                    const index = rangeAttribute.value;
                    if (!Number.isInteger(index) || index < 0 || index >= count) return [];
                    stream.setOffset(tableBase + index * offsetSize);
                    listOffset = tableBase + stream.readOffs();
                } else if (rangeAttribute.formCode === Form.SecOffset &&
                    rangeAttribute.value >= listBase && rangeAttribute.value < header.endOfs) {
                    listOffset = rangeAttribute.value;
                }
                if (listOffset != null) {
                    addressSize = size;
                    contributionEnd = header.endOfs;
                    break;
                }
                stream.setOffset(header.endOfs);
            }
            if (listOffset == null || listOffset >= contributionEnd) return [];
            stream.setOffset(listOffset);
            let currentBase = root?.getAttributeValue(Attr.LowPc) || 0;
            const addressAt = (index) => addressTable?.get(index, addressBase);
            const result = [];
            const add = (start, end) => {
                if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start) {
                    result.push({ address: start, address_end: end - 1 });
                }
            };
            while (stream.ofs < contributionEnd) {
                const kind = stream.read8();
                if (kind === 0) return result;
                if (kind === 1) currentBase = addressAt(stream.readULEB128());
                else if (kind === 2) {
                    const start = addressAt(stream.readULEB128());
                    const end = addressAt(stream.readULEB128());
                    add(start, end);
                } else if (kind === 3) {
                    const start = addressAt(stream.readULEB128());
                    add(start, start + stream.readULEB128());
                } else if (kind === 4) {
                    const start = stream.readULEB128();
                    const end = stream.readULEB128();
                    if (!Number.isSafeInteger(currentBase)) return [];
                    add(currentBase + start, currentBase + end);
                } else if (kind === 5) currentBase = stream.read(addressSize);
                else if (kind === 6) add(stream.read(addressSize), stream.read(addressSize));
                else if (kind === 7) {
                    const start = stream.read(addressSize);
                    add(start, start + stream.readULEB128());
                } else return [];
            }
        } catch (_) {
            // An unsupported or damaged range list must not hide ELF symbols.
        }
        return [];
    }

    inlineFunctions() {
        const functions = [];
        for (const unit of this.units) {
            this.walk(unit, (tag) => {
                if (tag.id !== Tag.InlinedSubroutine) return;
                const origin = this.reference(tag, Attr.AbstractOrigin);
                const name = this.attribute(tag, Attr.Name);
                if (!name) return;
                const scope = origin ? this.scope(origin) : '';
                let depth = 0;
                for (let parent = tag.parent; parent; parent = parent.parent) {
                    if (parent.id === Tag.InlinedSubroutine) depth++;
                }
                for (const range of this.ranges(tag)) {
                    functions.push({ name: scope ? scope + '::' + name : name,
                        ...range, depth });
                }
            });
        }
        return functions;
    }

    globals() {
        const globals = [];
        for (const unit of this.units) {
            this.walk(unit, (tag) => {
                if (tag.id !== Tag.Variable) return;
                for (let parent = tag.parent; parent && parent !== unit; parent = parent.parent) {
                    if ([Tag.Subprogram, Tag.LexicalBlock, Tag.InlinedSubroutine].includes(parent.id)) return;
                }
                const name = this.attribute(tag, Attr.Name);
                if (!name) return;
                const type = this.decodeType(this.typeOf(tag));
                globals.push({
                    name,
                    linkageName: this.attribute(tag, Attr.LinkageName),
                    scope: this.scope(tag),
                    address: this.location(tag),
                    constant: this.attribute(tag, Attr.ConstValue),
                    type
                });
            });
        }
        return globals;
    }
}

module.exports = { DwarfGlobals };
