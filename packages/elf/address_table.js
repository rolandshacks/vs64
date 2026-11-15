//
// Dwarf Address Table
//

//-----------------------------------------------------------------------------------------------//
// Required Modules
//-----------------------------------------------------------------------------------------------//

const { ElfSection } = require('elf/section');

//-----------------------------------------------------------------------------------------------//
// Address Table Section
//-----------------------------------------------------------------------------------------------//

class DwarfAddressTableSection extends ElfSection {
    constructor(sectionHeader) {
        super(sectionHeader);
        this._addressTables = this.#decodeAddressTable();
    }

    get(index, base) {
        const tables = this._addressTables;
        const table = base != null ? tables.get(base) : tables.values().next().value;
        if (!table || index < 0 || index >= table.length) return null;
        return table[index].address;
    }

    #decodeAddressTable() {

        const deserializer = this.getDeserializer();

        const tables = new Map();
        while (deserializer.ofs < this.bufferSize) {
            const unitHeader = deserializer.readDwarfUnitHeader();
            if (unitHeader.version != 5) {
                throw("DWARF version != 5 is not supported");
            }
            deserializer.setFormat(unitHeader.format);
            const addressSize = deserializer.read8();
            const segmentSelectorSize = deserializer.read8();
            const entries = [];
            tables.set(deserializer.ofs, entries);

            while (deserializer.ofs < unitHeader.endOfs) {
                const entry = {};
                if (segmentSelectorSize > 0) {
                    entry.segment = deserializer.read(segmentSelectorSize);
                }
                entry.address = deserializer.read(addressSize);
                entries.push(entry);
            }
        }
        return tables;
    }
}

//-----------------------------------------------------------------------------------------------//
// Module Exports
//-----------------------------------------------------------------------------------------------//

module.exports = {
    DwarfAddressTableSection: DwarfAddressTableSection
}
