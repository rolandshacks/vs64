//
// Debug Info - Elf/Dwarf
//

//-----------------------------------------------------------------------------------------------//
// Init module
//-----------------------------------------------------------------------------------------------//
// eslint-disable-next-line
BIND(module);

//-----------------------------------------------------------------------------------------------//
// Required Modules
//-----------------------------------------------------------------------------------------------//

const path = require('path');
const { Utils } = require('utilities/utils');
const { Elf, ElfSymbol } = require('elf/elf');
const { DebugSymbol, DebugAddressInfo, DebugDataType: Type } = require('debugger/debug_info_types');
const { DwarfGlobals } = require('elf/dwarf_globals');
const { DwarfLocals } = require('elf/dwarf_locals');
const { demangleRust } = require('elf/rust_demangle');

function dwarfType(type) {
    if (!type) return null;

    const byteSize = type.byteSize || 0;
    const result = {
        data_type: Type.VOID, data_size: byteSize, memory_size: byteSize,
        num_children: null, type_name: type.name || null, children: null, type_ref: null
    };

    if (type.kind === 'base' || type.kind === 'enum') {
        if (type.encoding === 0x02) result.data_type = Type.BOOL;
        else if (type.encoding === 0x04) result.data_type = byteSize === 4 ? Type.FLOAT32 : Type.FLOAT64;
        else if (type.encoding === 0x05 || type.encoding === 0x06) {
            result.data_type = { 1: Type.INT8, 2: Type.INT16, 4: Type.INT32, 8: Type.INT64 }[byteSize] || Type.VOID;
        } else {
            result.data_type = { 1: Type.UINT8, 2: Type.UINT16, 4: Type.UINT32, 8: Type.UINT64 }[byteSize] || Type.VOID;
        }
    } else if (type.kind === 'struct' || type.kind === 'union') {
        result.data_type = Type.STRUCT;
        result.data_size = 0;
        result.children = (type.members || []).map((member) =>
            dwarfSymbol(member.name, member.offset, member.type));
        result.num_children = result.children.length;
    } else if (type.kind === 'array') {
        const element = dwarfType(type.elementType);
        if (!element) return result;
        result.data_type = element.data_type;
        result.is_array = true;
        result.data_size = element.memory_size;
        result.num_children = type.count;
        result.memory_size = byteSize || (type.count != null ? type.count * element.memory_size : 0);
        result.type_name = type.name || element.type_name;
    } else if (type.kind === 'pointer') {
        result.data_type = Type.POINTER;
        result.data_size = 0;
        result.memory_size = byteSize || 2;
        const target = dwarfType(type.targetType);
        if (target) result.type_ref = dwarfSymbol(target.type_name || '*', 0, type.targetType);
    }
    return result;
}

function dwarfSymbol(name, value, type, isAddress = true) {
    const decoded = dwarfType(type);
    const symbol = new DebugSymbol(name, value, isAddress, null, 0,
        decoded?.data_size || 0, decoded?.memory_size || 0,
        decoded?.num_children || null, decoded?.data_type || Type.VOID,
        decoded?.type_name || null);
    if (decoded?.children) symbol.setChildren(decoded.children);
    if (decoded?.type_ref) symbol.setTypeRef(decoded.type_ref);
    if (decoded?.is_array) symbol.isArray = true;
    return symbol;
}

class ElfDebugInfo {
    static load(debug_info, project, filename) {

        let elf = null;

        try {
            elf = new Elf(project.basedir);
            elf.load(filename);
        } catch (err) {
            if (err.code == 'ENOENT') {
                throw("ELF file " + filename + " does not exist");
            } else {
                throw("unable to read debug database file '" + filename + "'");
            }
        }

        { // load source line information

            const section = elf.getSection(".debug_line");
            if (section) {
                const entries = section.entries;
                if (entries) {
                    for (const entry of entries) {

                        if (project.toolkit && project.toolkit.isRust) {
                            // Rust DWARF also names compiler library sources built outside this project.
                            const relativeSource = entry.source && path.relative(project.basedir, entry.source);
                            if (!relativeSource || relativeSource == '..' ||
                                relativeSource.startsWith('..' + path.sep) || path.isAbsolute(relativeSource) ||
                                !Utils.isFile(entry.source)) {
                                continue;
                            }
                        }

                        const addressInfo = new DebugAddressInfo(
                            entry.address,
                            entry.address_end,
                            entry.source,
                            entry.line
                        );

                        /*
                            console.log(
                                "$" + addressInfo.address.toString(16) +
                                "-$" + addressInfo.address_end.toString(16) +
                                ", " + addressInfo.source +
                                ":" + addressInfo.line
                            );
                        */

                        addressInfo.globalRef = debug_info._addresses.length;
                        debug_info._addresses.push(addressInfo);

                        for (let addr = addressInfo.address; addr <= addressInfo.address_end; addr++) {
                            debug_info._addressMap[addr] = addressInfo;
                        }

                        const normalizedPath = addressInfo.normalizedPath;

                        let currentSourceRef = debug_info.getOrCreateLineList(normalizedPath);
                        addressInfo.localRef = currentSourceRef.length;
                        addressInfo.localRefTable = currentSourceRef;
                        currentSourceRef.push(addressInfo);
                    }
                }
            }
        }

        let dwarfGlobals = [];
        let dwarfFunctionNames = new Map();
        try {
            const dwarf = new DwarfGlobals(elf);
            dwarfFunctionNames = dwarf.functionNames();
            // Keep other toolkits' stack frames anchored to their physical
            // functions; this source-level name overlay is for LLVM-MOS C++.
            debug_info._inlineFunctions = project.toolkit?.isLLVM ? dwarf.inlineFunctions() : [];
            dwarfGlobals = dwarf.globals().flatMap((entry) => {
                if (entry.address != null && entry.address >= 0 && entry.address <= 0xffff) {
                    return [{ symbol: dwarfSymbol(entry.name, entry.address, entry.type),
                        linkageName: entry.linkageName, scope: entry.scope }];
                }
                if (typeof entry.constant === 'number' && entry.type) {
                    return [{ symbol: dwarfSymbol(entry.name, entry.constant, entry.type, false),
                        linkageName: entry.linkageName, scope: entry.scope }];
                }
                return [];
            });
        } catch (err) {
            // Older or unsupported DWARF must not remove the ELF symbol table
            // or source line information from an otherwise usable binary.
            debug_info._dwarfGlobalsError = String(err);
        }
        try {
            const dwarfLocals = new DwarfLocals(elf);
            debug_info.getFunctionPrologueAt = (pc) => dwarfLocals.prologueAt(pc);
            debug_info.getLocalSymbolsAt = (pc, memory, registers) =>
                dwarfLocals.at(pc, memory, registers).map((entry, index) => {
                    const symbol = dwarfSymbol(entry.name, entry.location.value, entry.type,
                        entry.location.kind === 'address');
                    symbol.index = index;
                    return symbol;
                });
            // Rust's first body row can point into an external core source file.
            // Keep the function's source row at the prologue stop address.
            for (const prologue of dwarfLocals.prologues.values()) {
                if (debug_info._addressMap[prologue.stop]) continue;
                const source = debug_info._addressMap[prologue.entry];
                if (!source) continue;
                debug_info._addressMap[prologue.stop] = new DebugAddressInfo(
                    prologue.stop, prologue.stop, source.source, source.line);
            }
        } catch (err) {
            debug_info._dwarfLocalsError = String(err);
        }
        const nameCounts = new Map();
        for (const entry of dwarfGlobals) {
            const name = entry.symbol.name;
            nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
        }
        for (const entry of dwarfGlobals) {
            if (nameCounts.get(entry.symbol.name) > 1 && entry.scope) {
                entry.symbol.name = entry.scope + '::' + entry.symbol.name;
            }
        }

        {  // load symbol table

            const section = elf.getSection(".symtab");
            const usedGlobals = new Set();
            if (section) {
                const numSymbols = section.getSymbolCount();
                for (let i=0; i<numSymbols; i++) {
                    const symbol = section.getSymbol(i);
                    if (symbol.name && symbol.type == ElfSymbol.TypeObject) {
                        const found = dwarfGlobals.find((entry) => !usedGlobals.has(entry) &&
                            (entry.linkageName == symbol.name ||
                                (symbol.value != 0 && entry.symbol.isAddress &&
                                    entry.symbol.value == symbol.value)));
                        if (found) usedGlobals.add(found);
                        const debugSymbol = found ? found.symbol : new DebugSymbol(
                            symbol.name,
                            symbol.value,
                            true,
                            null,
                            0,
                            0, // data size type (8bit, 16bit, ...) is unknown (TODO)
                            symbol.size
                        );
                        if (!debugSymbol.memory_size) debugSymbol.memory_size = symbol.size;
                        debug_info.storeSymbol(debugSymbol);
                    } else if (symbol.name && symbol.type == ElfSymbol.TypeFunction && symbol.size > 0) {
                        const addressInfo = debug_info._addressMap[symbol.value];
                        debug_info.storeFunction({
                            name: dwarfFunctionNames.get(symbol.name) || demangleRust(symbol.name),
                            address: symbol.value,
                            address_end: symbol.value + symbol.size - 1,
                            source: addressInfo ? addressInfo.source : null,
                            line: addressInfo ? addressInfo.line : 0,
                            debugSymbols: null
                        });
                    }
                }
            }
            for (const entry of dwarfGlobals) {
                if (usedGlobals.has(entry)) continue;
                if (entry.symbol.isAddress && entry.symbol.value == 0) continue;
                debug_info.storeSymbol(entry.symbol);
            }
        }
    }
}


//-----------------------------------------------------------------------------------------------//
// Module Exports
//-----------------------------------------------------------------------------------------------//

module.exports = {
    ElfDebugInfo: ElfDebugInfo
}
