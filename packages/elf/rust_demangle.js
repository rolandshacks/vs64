// The Rust v0 symbol grammar used by rust-mos. Unsupported encodings retain
// their original symbol so a stack frame never receives a misleading name.
const PRIMITIVES = {
    a: 'i8', b: 'bool', c: 'char', d: 'f64', e: 'str', f: 'f32',
    h: 'u8', i: 'isize', j: 'usize', l: 'i32', m: 'u32', n: 'i128',
    o: 'u128', p: '_', s: 'i16', t: 'u16', u: '()', v: '...',
    x: 'i64', y: 'u64', z: '!'
};

// Rust v0 uses Punycode with '_' in place of the ASCII/non-ASCII separator.
function decodePunycode(encoded) {
    const separator = encoded.lastIndexOf('_');
    const basic = separator < 0 ? '' : encoded.slice(0, separator);
    const output = [...basic].map((char) => char.codePointAt(0));
    if (output.some((point) => point > 0x7f)) throw new Error('invalid Punycode');
    let pos = separator + 1;
    let codePoint = 128;
    let bias = 72;
    const adapt = (delta, count, first) => {
        delta = first ? Math.floor(delta / 700) : Math.floor(delta / 2);
        delta += Math.floor(delta / count);
        let k = 0;
        while (delta > 455) {
            delta = Math.floor(delta / 35);
            k += 36;
        }
        return k + Math.floor(36 * delta / (delta + 38));
    };
    while (pos < encoded.length) {
        const previous = 0;
        let value = previous;
        let weight = 1;
        for (let k = 36; ; k += 36) {
            if (pos >= encoded.length) throw new Error('truncated Punycode');
            const char = encoded[pos++];
            const digit = char >= 'a' && char <= 'z' ? char.charCodeAt(0) - 97 :
                char >= '0' && char <= '9' ? char.charCodeAt(0) - 22 : -1;
            if (digit < 0) throw new Error('invalid Punycode digit');
            value += digit * weight;
            if (!Number.isSafeInteger(value)) throw new Error('oversized Punycode');
            const threshold = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
            if (digit < threshold) break;
            weight *= 36 - threshold;
            if (!Number.isSafeInteger(weight)) throw new Error('oversized Punycode');
        }
        const count = output.length + 1;
        bias = adapt(value - previous, count, codePoint === 128);
        codePoint += Math.floor(value / count);
        if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
            throw new Error('invalid Unicode scalar');
        }
        output.splice(value % count, 0, codePoint);
    }
    return String.fromCodePoint(...output);
}

class RustV0Parser {
    constructor(symbol) {
        this.symbol = symbol;
        this.pos = 2;
        this.depth = 0;
    }

    take() {
        if (this.pos >= this.symbol.length) throw new Error('truncated symbol');
        return this.symbol[this.pos++];
    }

    expect(char) {
        if (this.take() !== char) throw new Error('invalid symbol');
    }

    base62() {
        let value = 0;
        if (this.symbol[this.pos] === '_') {
            this.pos++;
            return 0;
        }
        while (this.pos < this.symbol.length && this.symbol[this.pos] !== '_') {
            const char = this.take();
            const digit = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'.indexOf(char);
            if (digit < 0) throw new Error('invalid base62');
            value = value * 62 + digit;
            if (!Number.isSafeInteger(value)) throw new Error('oversized base62');
        }
        this.expect('_');
        return value + 1;
    }

    disambiguator() {
        if (this.symbol[this.pos] !== 's') return '0';
        this.pos++;
        if (this.symbol[this.pos] === '_') { this.pos++; return '1'; }
        let value = 0n;
        while (this.pos < this.symbol.length && this.symbol[this.pos] !== '_') {
            const digit = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'.indexOf(this.take());
            if (digit < 0) throw new Error('invalid disambiguator');
            value = value * 62n + BigInt(digit);
        }
        this.expect('_');
        return (value + 2n).toString();
    }

    identifier() {
        const disambiguator = this.disambiguator();
        const unicode = this.symbol[this.pos] === 'u';
        if (unicode) this.pos++;
        const start = this.pos;
        if (this.symbol[this.pos] === '0') this.pos++;
        else {
            while (/[0-9]/.test(this.symbol[this.pos] || '')) this.pos++;
        }
        if (start === this.pos) throw new Error('missing identifier length');
        const length = Number(this.symbol.slice(start, this.pos));
        if (!Number.isSafeInteger(length)) throw new Error('oversized identifier');
        if (this.symbol[this.pos] === '_') this.pos++;
        if (this.pos + length > this.symbol.length) throw new Error('truncated identifier');
        const encoded = this.symbol.slice(this.pos, this.pos + length);
        this.pos += length;
        return { name: unicode ? decodePunycode(encoded) : encoded, disambiguator };
    }

    backref(parse) {
        const start = this.pos - 1;
        const offset = this.base62() + 2;
        if (offset >= start) throw new Error('forward backref');
        const after = this.pos;
        this.pos = offset;
        try { return parse.call(this); }
        finally { this.pos = after; }
    }

    path(asType = false) {
        if (++this.depth > 64) throw new Error('deep symbol');
        try {
            const tag = this.take();
            if (tag === 'C') return this.identifier().name;
            if (tag === 'B') return this.backref(() => this.path(asType));
            if (tag === 'N') {
                const namespace = this.take();
                if (!/[a-zA-Z]/.test(namespace)) throw new Error('invalid namespace');
                const parent = this.path(true);
                const { name, disambiguator } = this.identifier();
                if (/[A-Z]/.test(namespace)) {
                    const label = { C: 'closure', S: 'shim' }[namespace] || namespace;
                    return parent + '::{' + label + (name ? ':' + name : '') +
                        '#' + disambiguator + '}';
                }
                return name ? parent + '::' + name : parent;
            }
            if (tag === 'M' || tag === 'X') {
                this.disambiguator();
                this.path(); // impl location, usually omitted from the display
                const self = this.type();
                return tag === 'X' ? '<' + self + ' as ' + this.path(true) + '>' : '<' + self + '>';
            }
            if (tag === 'Y') return '<' + this.type() + ' as ' + this.path(true) + '>';
            if (tag === 'I') {
                const parent = this.path(asType);
                const args = [];
                while (this.symbol[this.pos] !== 'E') {
                    if (this.pos >= this.symbol.length) throw new Error('unterminated generics');
                    if (this.symbol[this.pos] === 'L') {
                        this.pos++;
                        this.base62();
                        args.push("'_");
                    } else if (this.symbol[this.pos] === 'K') {
                        this.pos++;
                        args.push(this.constant());
                    } else args.push(this.type());
                }
                this.pos++;
                return parent + (asType ? '' : '::') + '<' + args.join(', ') + '>';
            }
            throw new Error('unsupported Rust path');
        } finally { this.depth--; }
    }

    type() {
        const tag = this.symbol[this.pos];
        if (Object.hasOwn(PRIMITIVES, tag)) {
            this.pos++;
            return PRIMITIVES[tag];
        }
        if (tag === 'R' || tag === 'Q' || tag === 'P' || tag === 'O') {
            this.pos++;
            if ((tag === 'R' || tag === 'Q') && this.symbol[this.pos] === 'L') {
                this.pos++;
                this.base62();
            }
            return { R: '&', Q: '&mut ', P: '*const ', O: '*mut ' }[tag] + this.type();
        }
        if (tag === 'S') { this.pos++; return '[' + this.type() + ']'; }
        if (tag === 'A') {
            this.pos++;
            const element = this.type();
            return '[' + element + '; ' + this.constant() + ']';
        }
        if (tag === 'T') {
            this.pos++;
            const items = [];
            while (this.symbol[this.pos] !== 'E') items.push(this.type());
            this.pos++;
            return '(' + items.join(', ') + (items.length === 1 ? ',' : '') + ')';
        }
        return this.path(true);
    }

    constant() {
        if (this.symbol[this.pos] === 'p') { this.pos++; return '_'; }
        const type = this.type();
        const negative = this.symbol[this.pos] === 'n';
        if (negative) this.pos++;
        const start = this.pos;
        while (/[0-9a-f]/.test(this.symbol[this.pos] || '')) this.pos++;
        const value = this.symbol.slice(start, this.pos);
        this.expect('_');
        const number = BigInt('0x' + value);
        if (type === 'bool') {
            if (negative || number > 1n) throw new Error('invalid boolean constant');
            return number === 1n ? 'true' : 'false';
        }
        if (type === 'char') {
            if (negative || number > 0x10ffffn || (number >= 0xd800n && number <= 0xdfffn)) {
                throw new Error('invalid character constant');
            }
            const char = String.fromCodePoint(Number(number));
            if (/^[\x00-\x1f\x7f]$/.test(char)) return "'\\u{" + number.toString(16) + "}'";
            return "'" + char.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
        }
        return (negative ? '-' : '') + number.toString();
    }
}

function demangleRust(symbol) {
    if (typeof symbol !== 'string' || !symbol.startsWith('_R')) return symbol;
    try {
        const parser = new RustV0Parser(symbol);
        const name = parser.path();
        // Rust symbols can append an instantiating crate; parsing the display
        // path is enough, but reject a malformed remainder.
        if (parser.pos < symbol.length && /[CMXYNIB]/.test(symbol[parser.pos])) parser.path();
        if (parser.pos !== symbol.length && !['.', '$'].includes(symbol[parser.pos])) return symbol;
        return name;
    } catch (_) {
        return symbol;
    }
}

module.exports = { demangleRust };
