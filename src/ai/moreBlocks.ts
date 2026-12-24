// More ready-made sub-circuits: battery charging, a Wi-Fi microcontroller, motors,
// a sensor, and switching a load.
//
// Checked on 2026-12-17 against the makers' documents: TP4056 (NanJing Top Power,
// pin descriptions, RPROG table and typical application), DRV8833 (TI SLVSAR1E,
// pin functions, 7.3 and 8 to 10), BME280 (Bosch BST-BME280-DS001-23, table 35 and
// figure 17; its pins run clockwise, unlike those of other chips), ESP32-S3-WROOM-1
// (Espressif datasheet v1.8, tables 3-1 and 4-1 to 4-3, chapter 9, and the hardware
// design guidelines for supply, EN, strapping pins, USB and antenna).
import { type BlockDef, BlockError, builder, capRating, formatOhms, nearestStandard } from './blockKit';

const P = 2.54;
const yes = (v: string | undefined, otherwise = 'yes'): boolean => !/^(no|false|0|off|none)$/i.test((v || otherwise).trim());

// ------------------------------------------------------------ battery charger

const TP4056 = 'C16581';

const chargerTp4056: BlockDef = {
  id: 'battery_charger_tp4056',
  title: 'Lithium battery charger, TP4056, up to 1 A from 5 V',
  description:
    'Charges one lithium-ion or lithium-polymer cell (3.7 V nominal, 4.2 V full) from 5 V, for example from the usb_c_power block. Built around the TP4056 (imported from the supplier with its real footprint): constant current, then constant voltage, stops by itself at a tenth of the set current. Red light while charging, green when done. It is a linear charger and gets warm: it reduces the current by itself when it is too hot. The cell has to have its own protection circuit; this block does not add one.',
  params: [
    { name: 'in_net', description: '5 V input net (4.5 to 5.5 V)', default: 'VBUS' },
    { name: 'bat_net', description: 'Net of the battery\'s positive pole', default: 'VBAT' },
    { name: 'charge_current', description: 'Charge current in amps, 0.13 to 1. Half the capacity of the cell per hour is gentle: 0.5 for 1000 mAh', default: '0.5' },
    { name: 'connector', description: '"yes" for a 2-pin battery connector, "no" when the battery is connected elsewhere', default: 'yes' },
  ],
  imports: [TP4056],
  build(d, sheetId, x, y, params, parts) {
    const amps = Number(params.charge_current);
    if (!(amps >= 0.13 && amps <= 1)) throw new BlockError('charge_current must be between 0.13 and 1 A: that is what the TP4056 can be set to.');
    // Datasheet: I = 1200 V / RPROG, with RPROG from 1.2 k (1 A) to 10 k (0.13 A). Never above what was asked for.
    const rProg = nearestStandard(1200 / amps, 'E24').above;
    const b = builder(d, sheetId, x, y);
    const VIN = params.in_net || 'VBUS', BAT = params.bat_net || 'VBAT', GND = 'GND';
    b.two('C', 0, 8 * P, '10u 16V', 'C_0805', VIN, GND);
    const u = b.addImported(parts[TP4056], 16 * P, 8 * P, { '1': /^TEMP/i, '2': /^PROG/i, '3': /^GND/i, '4': /^VCC/i, '5': /^BAT/i, '6': /STDBY/i, '7': /CHRG/i, '8': /^CE/i, '9': /EP|GND|PAD/i });
    const net = (n: string): string => `${u.ref}_${n}`;
    b.net(u, '4', VIN);
    b.net(u, '8', VIN); // enabled whenever there is power
    b.net(u, '3', GND);
    b.net(u, '9', GND);
    b.net(u, '1', GND); // no thermistor: grounding TEMP switches that function off
    b.net(u, '2', net('PROG'));
    b.net(u, '5', BAT);
    b.net(u, '7', net('CHRG'));
    b.net(u, '6', net('STDBY'));
    b.two('R', 32 * P, 8 * P, formatOhms(rProg), 'R_0603', net('PROG'), GND);
    b.two('C', 40 * P, 8 * P, '10u 16V', 'C_0805', BAT, GND);
    // Supply, LED, 1 k, open-drain status pin, as in the datasheet.
    [['Red', 'CHRG'], ['Green', 'STDBY']].forEach(([color, pin], i) => {
      const led = b.add('LED', i * 20 * P, 24 * P, { value: color, footprint: 'LED_0603', rot: 90 });
      const r = b.add('R', (i * 20 + 8) * P, 24 * P, { value: '1k', footprint: 'R_0603' });
      const mid = `${r.ref}_LED`;
      b.net(led, '2', VIN); // anode
      b.net(led, '1', mid);
      b.net(r, '1', mid);
      b.net(r, '2', net(pin));
    });
    if (yes(params.connector)) {
      const j = b.add('Conn_01x02', 52 * P, 8 * P, { value: 'BATTERY' });
      b.net(j, '1', BAT);
      b.net(j, '2', GND);
    }
    b.grow(62 * P, 34 * P);
    const real = 1200 / rProg;
    return {
      refs: b.refs,
      frame: { title: 'Battery charger', note: `Charges one lithium cell on ${BAT} from ${VIN} with about ${real.toFixed(2)} A. The red LED lights while it charges, the green one when it is done.` },
      nets: { input_5v: VIN, battery: BAT, ground: GND },
      notes: [
        `Charge current is about ${real.toFixed(2)} A (${formatOhms(rProg)} on PROG). Check that the cell allows it: usually up to its capacity in an hour, and half of that is kinder to it.`,
        'Use only a cell with a protection circuit (most pouch cells with wires have one, bare 18650 cells do not). Without it, a short circuit or deep discharge can start a fire. Check the polarity of the connector against the battery you buy: there is no standard.',
        `At the start of a charge it turns about ${((5 - 3.2) * real).toFixed(1)} W into heat. Give its heat pad copper on both sides with several vias; when it gets too hot it lowers the current by itself and charging only takes longer.`,
        'If a device runs from the battery while it is charging, its current is counted as charge current, and the charger may never report that it is done. For a device that is used while plugged in, add a power path (the power_mux_tps2121 block, for example).',
        `The battery delivers 3.0 to 4.2 V on ${BAT}. For 3.3 V from it use a low-dropout regulator such as ldo_sot23_5, not the AMS1117.`,
      ],
      ...b.size(),
    };
  },
};

// -------------------------------------------------------------------- ESP32

const ESP32S3 = 'C2913198';

const esp32s3: BlockDef = {
  id: 'esp32_s3',
  title: 'ESP32-S3 Wi-Fi and Bluetooth module with everything it needs',
  description:
    'ESP32-S3-WROOM-1 module (8 MB flash, imported from the supplier with its real footprint) with supply capacitors, power-up delay, RESET and BOOT buttons, native USB for programming and a serial header. Needs a 3.3 V supply that can deliver 0.5 A in bursts. The free GPIOs are left open. The area under the antenna is kept free of copper, and automatic placing puts the module at an edge with the antenna beyond it.',
  params: [
    { name: 'supply_net', description: '3.3 V supply net', default: '+3V3' },
    { name: 'usb', description: '"yes" to bring out USB (programming and serial over the USB connector), "no" to leave it out', default: 'yes' },
    { name: 'dp_net', description: 'Net for USB D+, as on the USB connector', default: 'USB_D+' },
    { name: 'dm_net', description: 'Net for USB D-, as on the USB connector', default: 'USB_D-' },
    { name: 'serial_header', description: '"yes" for a 4-pin header with the serial port (3V3, TX, RX, GND)', default: 'yes' },
  ],
  imports: [ESP32S3],
  build(d, sheetId, x, y, params, parts) {
    const b = builder(d, sheetId, x, y);
    const V33 = params.supply_net || '+3V3', GND = 'GND';
    const usb = yes(params.usb), serial = yes(params.serial_header);
    b.two('C', 0, 6 * P, '22u 10V', 'C_0805', V33, GND);
    b.two('C', 8 * P, 6 * P, '100n', 'C_0402', V33, GND);
    const u = b.addImported(parts[ESP32S3], 44 * P, 30 * P, {
      '1': /^GND/i, '2': /^3V3/i, '3': /^EN/i, '13': /IO19/i, '14': /IO20/i, '27': /IO0$/i, '36': /RXD0/i, '37': /TXD0/i, '40': /^GND/i, '41': /EP|GND/i,
    });
    const EN = `${u.ref}_EN`, BOOT = `${u.ref}_BOOT`;
    b.net(u, '2', V33);
    for (const pin of ['1', '40', '41']) b.net(u, pin, GND);
    b.net(u, '3', EN);
    b.net(u, '27', BOOT);
    // EN rises a little after the supply: 10 k and 1 uF, as Espressif recommends.
    b.two('R', 16 * P, 6 * P, '10k', 'R_0402', V33, EN);
    b.two('C', 24 * P, 6 * P, '1u', 'C_0402', EN, GND);
    b.two('R', 0, 20 * P, '10k', 'R_0402', V33, BOOT);
    const button = (name: string, dy: number, pin: string): void => {
      const s = b.add('SW_Push', 6 * P, dy, { value: name });
      b.net(s, '1', pin);
      b.net(s, '2', GND);
    };
    button('RESET', 32 * P, EN);
    button('BOOT', 40 * P, BOOT);
    if (usb) {
      b.net(u, '14', `${u.ref}_DP`);
      b.net(u, '13', `${u.ref}_DM`);
      b.two('R', 0, 50 * P, '22', 'R_0402', `${u.ref}_DP`, params.dp_net || 'USB_D+');
      b.two('R', 8 * P, 50 * P, '22', 'R_0402', `${u.ref}_DM`, params.dm_net || 'USB_D-');
    }
    if (serial) {
      const j = b.add('Conn_01x04', 18 * P, 50 * P, { value: 'SERIAL' });
      b.net(u, '37', `${u.ref}_TXD`);
      b.two('R', 28 * P, 50 * P, '499', 'R_0402', `${u.ref}_TXD`, `${u.ref}_TX`);
      b.net(u, '36', `${u.ref}_RX`);
      b.net(j, '1', V33);
      b.net(j, '2', `${u.ref}_TX`);
      b.net(j, '3', `${u.ref}_RX`);
      b.net(j, '4', GND);
    }
    b.grow(72 * P, 62 * P);
    return {
      refs: b.refs,
      frame: { title: 'ESP32-S3 module', note: `Wi-Fi and Bluetooth module with its reset and boot buttons${usb ? ', programmed over USB' : ''}${serial ? `${usb ? ' and' : ','} with a serial header` : ''}. Runs from ${V33}.` },
      nets: { supply_3v3: V33, ground: GND, reset: EN, boot: BOOT, ...(usb ? { usb_d_plus: params.dp_net || 'USB_D+', usb_d_minus: params.dm_net || 'USB_D-' } : {}) },
      notes: [
        `${V33} must be able to deliver 0.5 A: the module draws short bursts of that when it sends. On average it needs far less, around 0.1 A, which is what decides how warm the regulator gets.`,
        ...(usb ? ['It is programmed over USB without any extra chip. The first time, hold BOOT while pressing RESET.'] : ['Without USB it is programmed over the serial pins: hold BOOT while pressing RESET to start loading.']),
        'The module belongs at an edge of the board with its antenna beyond the edge. Keep metal, batteries and cables at least 15 mm away from the antenna, also inside the case. No copper may be below the antenna: the program keeps that area free.',
        'Strapping pins: IO45 must not be pulled high at power-up, IO46 must be low while BOOT is held, and IO3 decides where the debugger is. Use these, and IO0, last and with care.',
        'The other GPIOs are open: wire them to your own circuit or mark unused ones with no-connect flags.',
      ],
      ...b.size(),
    };
  },
};

// -------------------------------------------------------------------- motors

const DRV8833 = 'C50506';

const motorDrv8833: BlockDef = {
  id: 'motor_driver_drv8833',
  title: 'Driver for two small DC motors or one stepper, DRV8833, 2.7 to 10.8 V, 1.5 A each',
  description:
    'Runs two brushed DC motors in both directions, with speed control, or one bipolar stepper motor, from 3.3 V or 5 V logic. Built around the TI DRV8833 (imported from the supplier with its real footprint) with its capacitors and current limiting resistors. Protected against short circuit and overheating.',
  params: [
    { name: 'motor_supply', description: 'Net of the motor supply, 2.7 to 10.8 V', default: 'VM' },
    { name: 'motor_volts', description: 'Highest voltage of that supply, in volts', default: '6' },
    { name: 'logic_net', description: 'Supply of the logic that controls it (3.3 V or 5 V)', default: '+3V3' },
    { name: 'current_limit', description: 'Current limit per motor in amps, 0.2 to 1.5: a little more than the motor needs when it starts', default: '1' },
    { name: 'connectors', description: '"yes" for a 2-pin connector per motor', default: 'yes' },
  ],
  imports: [DRV8833],
  build(d, sheetId, x, y, params, parts) {
    const volts = Number(params.motor_volts), limit = Number(params.current_limit);
    if (!(volts >= 2.7 && volts <= 10.8)) throw new BlockError('The DRV8833 works from 2.7 to 10.8 V. Use a driver with a higher rating for this motor supply.');
    if (!(limit >= 0.2 && limit <= 1.5)) throw new BlockError('current_limit must be between 0.2 and 1.5 A: the DRV8833 carries 1.5 A per motor. Use a larger driver for more.');
    const b = builder(d, sheetId, x, y);
    const VM = params.motor_supply || 'VM', VCC = params.logic_net || '+3V3', GND = 'GND';
    // Chopping current = 0.2 V / Rsense (datasheet equation 1).
    const rSense = nearestStandard(0.2 / limit, 'E24').nearest;
    const real = 0.2 / rSense, watts = real * real * rSense;
    const rating = capRating(volts, 1.5);
    const bulk = b.add('CP', 0, 8 * P, { value: `100u ${rating}V`, footprint: 'CP_Radial_D6.3_P2.5' });
    b.net(bulk, '1', VM);
    b.net(bulk, '2', GND);
    b.two('C', 8 * P, 8 * P, `10u ${rating}V`, 'C_1206', VM, GND);
    const u = b.addImported(parts[DRV8833], 28 * P, 12 * P, {
      '1': /SLEEP/i, '2': /^AOUT1/i, '3': /^AISEN/i, '4': /^AOUT2/i, '5': /^BOUT2/i, '6': /^BISEN/i, '7': /^BOUT1/i, '8': /FAULT/i,
      '9': /^BIN1/i, '10': /^BIN2/i, '11': /^VCP/i, '12': /^VM/i, '13': /^GND/i, '14': /^VINT/i, '15': /^AIN2/i, '16': /^AIN1/i, '17': /GND|EP|PAD/i,
    });
    const net = (n: string): string => `${u.ref}_${n}`;
    b.net(u, '12', VM);
    b.net(u, '13', GND);
    b.net(u, '17', GND);
    b.net(u, '11', net('VCP'));
    b.net(u, '14', net('VINT'));
    b.two('C', 46 * P, 8 * P, '10n 25V', 'C_0603', net('VCP'), VM); // to the motor supply, not to ground
    b.two('C', 54 * P, 8 * P, '2.2u 10V', 'C_0603', net('VINT'), GND);
    // Running unless somebody pulls SLEEP low; FAULT is open drain.
    b.net(u, '1', net('SLEEP'));
    b.net(u, '8', net('FAULT'));
    b.two('R', 0, 28 * P, '10k', 'R_0603', VCC, net('SLEEP'));
    b.two('R', 8 * P, 28 * P, '10k', 'R_0603', VCC, net('FAULT'));
    const size = watts <= 0.2 ? 'R_1206' : 'R_2512';
    b.net(u, '3', net('AISEN'));
    b.net(u, '6', net('BISEN'));
    b.two('R', 46 * P, 28 * P, formatOhms(rSense), size, net('AISEN'), GND);
    b.two('R', 54 * P, 28 * P, formatOhms(rSense), size, net('BISEN'), GND);
    const inputs: [string, string][] = [['16', 'AIN1'], ['15', 'AIN2'], ['9', 'BIN1'], ['10', 'BIN2']];
    for (const [pin, name] of inputs) b.net(u, pin, net(name));
    const outputs: [string, string][] = [['2', 'AOUT1'], ['4', 'AOUT2'], ['7', 'BOUT1'], ['5', 'BOUT2']];
    for (const [pin, name] of outputs) b.net(u, pin, net(name));
    if (yes(params.connectors)) {
      (['A', 'B'] as const).forEach((m, i) => {
        const j = b.add('Conn_01x02', (64 + i * 8) * P, 8 * P, { value: `MOTOR ${m}` });
        b.net(j, '1', net(`${m}OUT1`));
        b.net(j, '2', net(`${m}OUT2`));
      });
    }
    b.current(VM, Number((2 * real).toFixed(2)));
    b.grow(82 * P, 38 * P);
    return {
      refs: b.refs,
      frame: { title: 'Motor driver', note: `Runs two small DC motors or one stepper from ${VM}, forwards and backwards, limited to about ${real.toFixed(2)} A each.` },
      nets: { motor_supply: VM, logic_supply: VCC, ground: GND, ...Object.fromEntries(inputs.map(([, n]) => [n.toLowerCase(), net(n)])), sleep: net('SLEEP'), fault: net('FAULT'), ...Object.fromEntries(outputs.map(([, n]) => [n.toLowerCase(), net(n)])) },
      notes: [
        `Connect ${inputs.map(([, n]) => net(n)).join(', ')} to outputs of the microcontroller. Per motor: IN1 high and IN2 low runs it one way, the other way round runs it backwards, both low lets it coast, both high brakes it. Speed is set by switching one of the two on and off quickly (PWM).`,
        `The current is limited to about ${real.toFixed(2)} A per motor (${formatOhms(rSense)} ohm; these must be real current sense resistors of 1 %, ${size.slice(2)} size). A motor that is blocked draws its full starting current: make sure the limit suits it.`,
        `${VM} has to deliver up to ${(2 * real).toFixed(1)} A. Feed it from the battery or supply directly, not through the regulator that feeds the logic: motors make it dip and spike. Grounds of both have to be joined.`,
        `${net('SLEEP')} and ${net('FAULT')} are pulled up, so the driver runs by itself. Connect SLEEP to an output to save power, and FAULT to an input to learn about a short circuit or overheating.`,
        'Its heat goes into the pad below it: give it ground copper on both sides with several vias. With both motors at full current it gets hot.',
        'For a stepper motor, one winding goes to each connector.',
      ],
      ...b.size(),
    };
  },
};

// -------------------------------------------------------------------- sensor

const BME280 = 'C92489';

const sensorBme280: BlockDef = {
  id: 'sensor_bme280',
  title: 'Temperature, humidity and air pressure sensor, BME280, on I2C',
  description:
    'Bosch BME280 (imported from the supplier with its real footprint) wired for I2C with its two capacitors and, if wanted, the pull-up resistors of the bus. Address 0x76 or 0x77, so two of them fit on one bus.',
  params: [
    { name: 'supply_net', description: 'Supply, 1.8 to 3.6 V', default: '+3V3' },
    { name: 'sda_net', description: 'I2C data net', default: 'SDA' },
    { name: 'scl_net', description: 'I2C clock net', default: 'SCL' },
    { name: 'address', description: '0x76 or 0x77', default: '0x76' },
    { name: 'pull_ups', description: '"yes" to add the 4.7 k pull-ups of the bus, "no" when another block or module has them', default: 'yes' },
  ],
  imports: [BME280],
  build(d, sheetId, x, y, params, parts) {
    const address = (params.address || '0x76').trim().toLowerCase();
    if (address !== '0x76' && address !== '0x77') throw new BlockError('The address can only be 0x76 or 0x77.');
    const b = builder(d, sheetId, x, y);
    const VDD = params.supply_net || '+3V3', SDA = params.sda_net || 'SDA', SCL = params.scl_net || 'SCL', GND = 'GND';
    const u = b.addImported(parts[BME280], 12 * P, 8 * P, { '1': /^GND/i, '2': /^CSB/i, '3': /^SDI/i, '4': /^SCK/i, '5': /^SDO/i, '6': /^VDDIO/i, '7': /^GND/i, '8': /^VDD$/i });
    b.net(u, '8', VDD);
    b.net(u, '6', VDD);
    b.net(u, '2', VDD); // chip select high means I2C
    b.net(u, '1', GND);
    b.net(u, '7', GND);
    b.net(u, '3', SDA);
    b.net(u, '4', SCL);
    b.net(u, '5', address === '0x76' ? GND : VDD);
    b.two('C', 28 * P, 8 * P, '100n', 'C_0402', VDD, GND);
    b.two('C', 36 * P, 8 * P, '100n', 'C_0402', VDD, GND);
    if (yes(params.pull_ups)) {
      b.two('R', 44 * P, 8 * P, '4.7k', 'R_0402', VDD, SDA);
      b.two('R', 52 * P, 8 * P, '4.7k', 'R_0402', VDD, SCL);
    }
    b.grow(62 * P, 18 * P);
    return {
      refs: b.refs,
      frame: { title: 'BME280 sensor', note: `Measures temperature, humidity and air pressure. Read over I2C on ${SDA} and ${SCL}, address ${address}.` },
      nets: { supply: VDD, sda: SDA, scl: SCL, ground: GND },
      notes: [
        `Its I2C address is ${address}. One pair of pull-ups per bus is enough: place further sensors with pull_ups "no".`,
        'It measures the board as much as the air: put it at an edge or a corner, far from regulators and chips that get warm, and let air reach the hole in its lid. Do not cover, wash or coat it.',
        'Its pins are numbered clockwise, unlike those of nearly every other chip. The imported footprint is right about that; do not "correct" it.',
      ],
      ...b.size(),
    };
  },
};

// --------------------------------------------------------------- load switch

const mosfetSwitch: BlockDef = {
  id: 'mosfet_switch',
  title: 'Switch a load from a microcontroller pin (N-MOSFET), up to 2 A and 24 V',
  description:
    'Lets a 3.3 V or 5 V logic output switch a relay, solenoid, fan, pump or LED strip. An AO3400A N-channel MOSFET switches the ground side of the load; a gate resistor and a pull-down keep it quiet and off at power-up, and a diode takes the voltage spike of coils and motors.',
  params: [
    { name: 'control_net', description: 'Net of the logic output that switches it (high = on)', default: 'LOAD_ON' },
    { name: 'load_supply', description: 'Supply of the load, connected to its positive side', default: '+12V' },
    { name: 'load_volts', description: 'Voltage of that supply', default: '12' },
    { name: 'load_current', description: 'Largest current of the load in amps (up to 2)', default: '1' },
    { name: 'diode', description: '"yes" for the diode that coils and motors need, "no" for LEDs and heaters', default: 'yes' },
    { name: 'connector', description: '"yes" for a 2-pin connector for the load', default: 'yes' },
  ],
  build(d, sheetId, x, y, params) {
    const amps = Number(params.load_current), volts = Number(params.load_volts);
    if (!(amps > 0 && amps <= 2)) throw new BlockError('This switch is for loads up to 2 A: more would make the small transistor too hot. Use a larger MOSFET for this load.');
    if (!(volts > 0 && volts <= 24)) throw new BlockError('This switch is for supplies up to 24 V: the AO3400A takes 30 V at most.');
    const b = builder(d, sheetId, x, y);
    const CTL = params.control_net || 'LOAD_ON', SUP = params.load_supply || '+12V', GND = 'GND';
    const q = b.add('Q_NMOS_GSD', 16 * P, 10 * P, { value: 'AO3400A', footprint: 'SOT-23' });
    const GATE = `${q.ref}_G`, OUT = `${q.ref}_LOAD`;
    b.net(q, '1', GATE);
    b.net(q, '2', GND);
    b.net(q, '3', OUT);
    b.two('R', 0, 10 * P, '100', 'R_0603', CTL, GATE);
    b.two('R', 8 * P, 10 * P, '100k', 'R_0603', GATE, GND);
    if (yes(params.diode)) {
      const dio = b.add('D_Schottky', 28 * P, 10 * P, { value: 'SS34', footprint: 'D_SMA' });
      b.net(dio, '1', SUP); // cathode to the supply: it conducts only when the load is switched off
      b.net(dio, '2', OUT);
    }
    if (yes(params.connector)) {
      const j = b.add('Conn_01x02', 38 * P, 10 * P, { value: 'LOAD' });
      b.net(j, '1', SUP);
      b.net(j, '2', OUT);
    }
    b.grow(48 * P, 20 * P);
    // 48 mOhm at most with 2.5 V on the gate.
    const watts = amps * amps * 0.048;
    return {
      refs: b.refs,
      frame: { title: 'Load switch', note: `${CTL} high switches on the load between ${SUP} and ${OUT}, up to ${amps} A.` },
      nets: { control: CTL, load_supply: SUP, load_switched: OUT, ground: GND },
      notes: [
        `${CTL} high switches the load on. It is off while the microcontroller starts. The load sits between ${SUP} and ${OUT}; its negative side is not ground.`,
        `At ${amps} A the transistor turns at most ${watts < 0.1 ? `${Math.round(watts * 1000)} mW` : `${watts.toFixed(2)} W`} into heat.${watts > 0.1 ? ' Give its drain and source some copper.' : ''}`,
        yes(params.diode) ? 'The diode is needed for anything with a coil: relays, solenoids, motors, fans.' : 'There is no diode: do not connect anything with a coil (relay, motor, solenoid, long cable), or the transistor is destroyed when it switches off.',
        'Use the AO3400A or another type that is fully on at 2.5 V. Many MOSFETs need 10 V at the gate and would overheat here.',
      ],
      ...b.size(),
    };
  },
};

export const MORE_BLOCKS: BlockDef[] = [esp32s3, chargerTp4056, motorDrv8833, mosfetSwitch, sensorBme280];
