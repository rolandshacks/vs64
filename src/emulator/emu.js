//
// Emulator MOS 6502
//

const fs = require('fs');
const process = require('process');

//-----------------------------------------------------------------------------------------------//
// Init module
//-----------------------------------------------------------------------------------------------//
// eslint-disable-next-line
BIND(module);

//-----------------------------------------------------------------------------------------------//
// Required Modules
//-----------------------------------------------------------------------------------------------//
const { DebugInterface, DebugInterruptReason, DebugStepType, MemoryType, CpuState } = require('debugger/debug');
const { CPU6502 } = require('cpu/cpu');

function getTime() {
    const t = process.hrtime();
    return t[0]*1000000 + ((t[1]/1000)|0);
}

//-----------------------------------------------------------------------------------------------//
// Emulator Constants
//-----------------------------------------------------------------------------------------------//

const EmulatorConstants = {
    EmulatorIterationMaxSteps: 0,       // max steps per iteration (0: no limit)
    EmulatorIterationExecutionTime: 10, // milliseconds
    EmulatorIterationSleepTime: 10,     // milliseconds
};

//-----------------------------------------------------------------------------------------------//
// EmulatedCpu
//-----------------------------------------------------------------------------------------------//

class EmulatedCpu extends CPU6502 {
    getState() {
        const cpuState = new CpuState();

        cpuState.cpuRegisters.set(
            this.PC,
            this.A,
            this.X,
            this.Y,
            this.S
        );

        cpuState.cpuFlags.set(
            this.N,
            this.Z,
            this.B,
            this.C,
            this.V,
            this.I
        );

        cpuState.cpuInfo.set(
            this.irq,
            this.nmi,
            this._opcode,
            this.cycleCounter,
            this._callStack,
            0,  // (TODO) not supported: raster line
            0,  // (TODO) not supported: raster cycle
            0,  // (TODO) not supported: zero0
            0,  // (TODO) not supported: zero1
        );

        return cpuState;
    }

}


//-----------------------------------------------------------------------------------------------//
// Emulator
//-----------------------------------------------------------------------------------------------//

class Emulator extends DebugInterface {

    constructor(session) {
        super(session);
        this._memory = new Uint8Array(65536);
        this._cpu = new EmulatedCpu(this._memory);
        this.reset();
    }

    getCpuState() {
        return this._cpu.getState();
    }

    init() {
        super.init();
    }

    async start() {
        super.start();
        this.run(null, false);
    }

    async resume() {
        super.resume();
        this.run(null, true);
    }

    async pause() {
        super.pause();
    }

    async stop() {
        super.stop();
    }

    async do_step(debugStepType) {

        const cpu = this._cpu;
        const session = this._session;
        const debugInfo = session._debugInfo;

        const runFlags = {
            debugStepType: debugStepType,
            stopAtStackDepth: null,
            stackDepthMax: null,
            stepStartAddress: debugInfo.getAddressInfo(cpu.PC),
            stepSeenAddresses: new Set([cpu.PC])
        };

        const callStackDepth = cpu._callStack.length;

        if (debugStepType == DebugStepType.STEP_OVER) {
            if (debugInfo) {
                runFlags.stopAtStackDepth = callStackDepth;
            }
        } else if (debugStepType == DebugStepType.STEP_OUT) {
            runFlags.stopAtStackDepth = (callStackDepth > 0) ? callStackDepth - 1 : null;
        }

        this.run(runFlags, true);
    }

    run(runFlags, continueExecution) {
        let thisInstance = this;
        setTimeout(() => { thisInstance.runLoop(runFlags, continueExecution, false); }, 0);
        this.fireEvent('started');
    }

    runLoop(runFlags, continueExecution, stopRun) {

        const cpu = this._cpu;
        const session = this._session;
        const debugInfo = session._debugInfo;
        const breakpoints = session._breakpoints;

        let exitReason = DebugInterruptReason.UNKNOWN;

        let breakpointIndex = 0;
        let statementCounter = 0;

        let skipNextBreakpoint = (continueExecution ? true : false);

        let lastPC = 0;

        // execution is interrupted after a defined amount of time
        // to let JS proceed with other tasks from the queue
        let startTime = getTime();
        let endTime = 0;
        if (EmulatorConstants.EmulatorIterationExecutionTime > 0) {
            endTime = startTime + EmulatorConstants.EmulatorIterationExecutionTime * 1000;
        }
        let checkCounter = 0;

        while (true == this._running) {

            let pc = cpu.PC;

            if (!skipNextBreakpoint) {
                if (!breakpoints.empty()) {
                    if (pc < lastPC) {
                        breakpointIndex = 0;
                    }

                    breakpointIndex = breakpoints.nextByAddress(pc, breakpointIndex);

                    let breakpoint = breakpoints.at(breakpointIndex);
                    if (null != breakpoint && pc ==  breakpoint.address) {
                        const start = runFlags && runFlags.stepStartAddress;
                        const current = start && debugInfo.getAddressInfo(pc);
                        const sameStepLine = !session._isBasic && runFlags &&
                            (runFlags.debugStepType == DebugStepType.STEP_IN ||
                                runFlags.debugStepType == DebugStepType.STEP_OVER) &&
                            (runFlags.debugStepType != DebugStepType.STEP_OVER ||
                                runFlags.stopAtStackDepth == null ||
                                cpu._callStack.length <= runFlags.stopAtStackDepth) &&
                            !breakpoint.isBasic && !breakpoint.logMessage && current &&
                            breakpoint.normalizedPath == start.normalizedPath &&
                            breakpoint.line == start.line &&
                            current.normalizedPath == start.normalizedPath &&
                            current.line == start.line;
                        if (!sameStepLine) {
                            if (null != breakpoint.logMessage) {
                                this.fireEvent('logpoint', breakpoint);
                            } else {
                                this.fireEvent('breakpoint', breakpoint);
                                exitReason = DebugInterruptReason.BREAKPOINT;
                                break;
                            }
                        }
                    }
                }

                if (runFlags) {
                    if (runFlags.stopAtAddress && pc == runFlags.stopAtAddress) {
                        exitReason = DebugInterruptReason.BREAKPOINT;
                        break;
                    }
                }
            }

            lastPC = pc;

            cpu.step();

            let repeatedStepAddress = false;

            if (runFlags) {
                if (!session._isBasic) {
                    const waitingForReturn = (runFlags.debugStepType == DebugStepType.STEP_OVER ||
                        runFlags.debugStepType == DebugStepType.STEP_OUT) &&
                        runFlags.stopAtStackDepth != null && cpu._callStack.length > runFlags.stopAtStackDepth;
                    repeatedStepAddress = !waitingForReturn && runFlags.stepSeenAddresses.has(cpu.PC);
                    runFlags.stepSeenAddresses.add(cpu.PC);
                }
                if (!runFlags.stackDepthMax || cpu._callStack.length > runFlags.stackDepthMax) {
                    runFlags.stackDepthMax = cpu._callStack.length;
                }

                if (runFlags.debugStepType == DebugStepType.STEP_OUT) {
                    if (runFlags.stopAtStackDepth != null) {
                        if (cpu._callStack.length == runFlags.stopAtStackDepth) {
                            stopRun = true;
                        }
                    }
                } else if (runFlags.debugStepType == DebugStepType.STEP_OVER) {
                    if (runFlags.stopAtAddress == null) {
                        if (runFlags.stopAtStackDepth != null) {

                            if (cpu._callStack.length <= runFlags.stopAtStackDepth) {

                                const stepStartAddress = runFlags.stepStartAddress;
                                const addressInfo = stepStartAddress ? debugInfo.getAddressInfo(cpu.PC) : null;

                                if (stepStartAddress && addressInfo) {
                                    stopRun = (addressInfo.normalizedPath != stepStartAddress.normalizedPath ||
                                        addressInfo.line != stepStartAddress.line);
                                } else if (!stepStartAddress) {
                                    stopRun = true;
                                } else if (runFlags.stackDepthMax > runFlags.stopAtStackDepth) {
                                    stopRun = true;
                                }
                            }

                        } else {
                            stopRun = true;
                        }
                    }
                } else if (runFlags.debugStepType == DebugStepType.STEP_IN) {
                    const prologue = debugInfo.getFunctionPrologueAt?.(cpu.PC);
                    if (prologue) runFlags.stepPrologue = prologue;
                    const stepStartAddress = runFlags.stepStartAddress;
                    if (stepStartAddress) {
                        const addressInfo = debugInfo.getAddressInfo(cpu.PC);
                        if (!addressInfo || addressInfo.normalizedPath != stepStartAddress.normalizedPath ||
                            addressInfo.line != stepStartAddress.line) {
                            stopRun = true;
                        } else {
                            stopRun = false; // continue as there just was an RTS to the same code line
                        }
                    } else {
                        stopRun = true;
                    }
                    const pending = runFlags.stepPrologue;
                    if (pending && cpu.PC >= pending.entry && cpu.PC < pending.stop) {
                        stopRun = false;
                    }
                }
                if (repeatedStepAddress) stopRun = true;
            }

            if (stopRun) {
                const addressInfo = debugInfo.getAddressInfo(cpu.PC);
                const stepOutFinished = (runFlags && runFlags.debugStepType == DebugStepType.STEP_OUT &&
                    runFlags.stopAtStackDepth != null && cpu._callStack.length == runFlags.stopAtStackDepth);
                if (addressInfo != null || repeatedStepAddress || debugInfo.hasAddresses === false || stepOutFinished) {
                    exitReason = DebugInterruptReason.BREAKPOINT;
                    break;
                }
            }

            if (cpu.B) {
                this.fireEvent('break', pc);
                exitReason = DebugInterruptReason.BREAK;
                break;
            }

            if (true == cpu._returnReached) {
                exitReason = DebugInterruptReason.EXIT;
                break;
            }

            statementCounter++;
            if (EmulatorConstants.EmulatorIterationMaxSteps > 0 &&
                statementCounter > EmulatorConstants.EmulatorIterationMaxSteps) {
                    exitReason = DebugInterruptReason.YIELD;
                break;
            }

            checkCounter++;
            if (checkCounter >= 1000) {
                checkCounter = 0;
                if (endTime > 0) {
                    let currentTime = getTime();
                    if (currentTime >= endTime) {
                        exitReason = DebugInterruptReason.YIELD;
                        break;
                    }
                }
            }

            skipNextBreakpoint = false;
        }

        if (!this._running) {
            exitReason = DebugInterruptReason.INTERRUPTED;
        }

        if (this._running && exitReason == DebugInterruptReason.YIELD) {
            let thisInstance = this;
            if (EmulatorConstants.EmulatorIterationSleepTime > 0) {
                setTimeout(
                    () => { thisInstance.runLoop(runFlags, false, stopRun); },
                    EmulatorConstants.EmulatorIterationSleepTime
                );
            } else {
                process.nextTick(() => { thisInstance.runLoop(runFlags, false, stopRun); });
            }
        } else {
            this.fireEvent('stopped', exitReason);
        }
    }

    async setBreakpoints(_breakpoints_) {

    }

    reset(startAddress) {

        const cpu = this._cpu;

        cpu.reset();

        cpu.S = 0xFF; // initialize stack pointer
        if (startAddress) {
            cpu.PC = startAddress;
        }

        cpu._opcode = this.readSync( cpu.PC );
        cpu.resetCycleCounter();
    }

    readSync(addr) {
        const cpu = this._cpu;
        return cpu.readMem(addr);
    }

    readMemory(startAddress, endAddress, memoryType) {

        const ramOnly = (memoryType == MemoryType.Ram);

        const cpu = this._cpu;

        if (ramOnly || !cpu.is6510ModeEnabled() || endAddress < 0xa000) {
            return this._memory.slice(startAddress, endAddress+1);
        }

        const sz = endAddress + 1 - startAddress;
        if (sz < 1) return null;

        const mem = new Uint8Array(sz);
        for (let i=0; i<sz; i++) {
            mem[i] = this.readSync(startAddress+i);
        }

        return mem;
    }

    async read(addr, size) {
        let val = this.readSync(addr);
        if (size > 1) val += (this.readSync(addr+1) << 8);
        return val;
    }

    writeSync(addr, value) {
        const cpu = this._cpu;
        cpu.writeMem(addr, value);
    }

    async write(addr, value) {
        this.writeSync(addr, value);
    }

    async loadProgram(filename, autoOffsetCorrection, forcedStartAddress) {

        let prg = null;

        try {
            prg = fs.readFileSync(filename);
        } catch (err) {
            if (err.code == 'ENOENT') {
                throw("file " + filename + " does not exist");
            } else {
                throw("unable to read file '" + filename + "'");
            }
        }

        this._prg = prg;

        this.injectProgram(prg, autoOffsetCorrection, forcedStartAddress);
    }

    injectProgram(prg, autoOffsetCorrection, forcedStartAddress) {

        const cpu = this._cpu;

        let addr = ((prg[1] << 8) | prg[0]);
        let data = prg.slice(2);
        let startAddr = addr;

        if (null != forcedStartAddress) {

            startAddr = forcedStartAddress;

        } else if (true == autoOffsetCorrection) {

            // skip if...
            // starts with valid next statement address
            //        and SYS basic comment
            //        and end of statement zero bytes
            //        !byte $0c,$08,$b5,$07,$9e,$20,$32,$30,$36,$32,$00,$00,$00
            //                              SYS       2   0   6   2

            let addrNextBasic = ((data[1] << 8) | data[0]);
            let maxHeaderBytes = 32;
            let delta = (addrNextBasic - addr);

            if (delta > 0 && delta < maxHeaderBytes) {

                // skip 2 address bytes of next basic token
                let ofs = 2;

                // scanning for "SYS" command 0x9e
                while (ofs < maxHeaderBytes) {
                    if (data[ofs] == 0x9e) break;
                    ofs++;
                }

                ofs++;

                // skip optional spaces
                while (data[ofs] == 0x20) {
                    ofs++;
                }

                // parse call address
                let addressCalc = 0;
                while (ofs < maxHeaderBytes) {
                    let c = data[ofs];
                    if (c < 0x30 || c > 0x39) break;
                    addressCalc = addressCalc * 10 + (data[ofs]-0x30);
                    ofs++;
                }

                startAddr = addressCalc;
            }
        }

        this.reset(startAddr||0);
        this._memory.set(data, addr);
        cpu._opcode = this.readSync( cpu.PC );
    }
}

//-----------------------------------------------------------------------------------------------//
// Module Exports
//-----------------------------------------------------------------------------------------------//

module.exports = {
    Emulator: Emulator,
    DebugInterruptReason: DebugInterruptReason
}
