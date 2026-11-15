//
// Dwarf Abbreviation Table
//

//-----------------------------------------------------------------------------------------------//
// Required Modules
//-----------------------------------------------------------------------------------------------//

const { ElfSection } = require('elf/section');
const { DwarfFormCodes } = require('elf/types');

//-----------------------------------------------------------------------------------------------//
// Elf Abbreviation Table Section
//-----------------------------------------------------------------------------------------------//

class DwarfAbbreviationTableSection extends ElfSection {
    constructor(sectionHeader) {
        super(sectionHeader);
        this._abbreviations = null;
    }

    get(code, tableOffset) {
        if (!this._abbreviations) return null;
        const table = this._abbreviations.get(tableOffset);
        return table ? table.get(code) : null;
    }

    resolve() {
        if (!super.resolve()) return;

        const deserializer = this.getDeserializer();
        const endOfs = deserializer.ofs + this._header.size;

        this._abbreviations = new Map();
        let table = new Map();
        this._abbreviations.set(deserializer.ofs, table);

        while (!deserializer.eof()) {
            if (deserializer.ofs >= endOfs) {
                break;
            }

            const abbreviation = {};

            abbreviation.code = deserializer.readULEB128();
            if (!abbreviation.code) {
                if (deserializer.ofs < endOfs) {
                    table = new Map();
                    this._abbreviations.set(deserializer.ofs, table);
                }
                continue; // end of abbreviations for unit
            }

            abbreviation.tag = deserializer.readULEB128();
            abbreviation.hasChildren = (deserializer.read8() != 0x0);
            abbreviation.attributes = [];

            while (!deserializer.eof()) {
                if (deserializer.ofs >= endOfs) {
                    break;
                }

                const attribute = {
                    name: deserializer.readULEB128(),
                    formCode: deserializer.readULEB128(),
                    implicitConst: null
                };

                if (!attribute.name || !attribute.formCode) break;

                if (attribute.formCode == DwarfFormCodes.ImplicitConst) {
                    attribute.implicitConst = deserializer.readLEB128();    
                }

                abbreviation.attributes.push(attribute);
            }

            table.set(abbreviation.code, abbreviation);

        }
    }
}

//-----------------------------------------------------------------------------------------------//
// Module Exports
//-----------------------------------------------------------------------------------------------//

module.exports = {
    DwarfAbbreviationTableSection: DwarfAbbreviationTableSection
}
