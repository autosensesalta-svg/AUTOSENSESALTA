import time
from machine import Pin


class MCP2515:
    """Driver MicroPython para MCP2515 con cristal de 8 MHz (500 kbps Renault Logan / 125 kbps)."""

    MODE_NORMAL = 0x00
    MODE_LOOPBACK = 0x40
    MODE_LISTEN_ONLY = 0x60
    MODE_CONFIG = 0x80

    # Timings oficiales para cristal de 8.000 MHz
    BITRATE_8MHZ = {
        500: (0x00, 0x90, 0x02),  # 500 kbps (ISO 15765-4 / CAN-V Renault Logan)
        250: (0x00, 0xB1, 0x05),  # 250 kbps
        125: (0x01, 0xB1, 0x05),  # 125 kbps (CAN Confort)
    }

    def __init__(self, spi, cs_pin):
        self.spi = spi
        self.cs = Pin(cs_pin, Pin.OUT, value=1)
        self.bitrate = 500
        self.reset()

    def _select(self):
        self.cs.value(0)

    def _unselect(self):
        self.cs.value(1)

    def reset(self):
        self._select()
        self.spi.write(bytes([0xC0]))
        self._unselect()
        time.sleep_ms(15)

    def read_register(self, reg):
        self._select()
        self.spi.write(bytes([0x03, reg]))
        val = self.spi.read(1)
        self._unselect()
        return val[0]

    def write_register(self, reg, val):
        self._select()
        self.spi.write(bytes([0x02, reg, val]))
        self._unselect()

    def modify_register(self, reg, mask, val):
        self._select()
        self.spi.write(bytes([0x05, reg, mask, val]))
        self._unselect()

    def set_mode(self, mode):
        self.modify_register(0x0F, 0xE0, mode)
        time.sleep_ms(10)
        return (self.read_register(0x0E) & 0xE0) == mode

    def init_can(self, bitrate_kbps=500, mode=0x00):
        """Inicializa MCP2515 (8 MHz) a 500/250/125 kbps y acepta todos los IDs en RXB0 y RXB1."""
        self.bitrate = bitrate_kbps
        self.reset()
        self.set_mode(self.MODE_CONFIG)

        cnf1, cnf2, cnf3 = self.BITRATE_8MHZ.get(bitrate_kbps, self.BITRATE_8MHZ[500])
        self.write_register(0x2A, cnf1)  # CNF1
        self.write_register(0x29, cnf2)  # CNF2
        self.write_register(0x28, cnf3)  # CNF3

        # Aceptar cualquier trama (sin filtros) en RXB0 (con rollover BUKT=1) y RXB1
        self.write_register(0x60, 0x64)  # RXB0CTRL
        self.write_register(0x70, 0x60)  # RXB1CTRL

        # Limpiar banderas de interrupcion
        self.write_register(0x2C, 0x00)

        return self.set_mode(mode)

    def init_loopback(self):
        return self.init_can(500, self.MODE_LOOPBACK)

    def send_message(self, can_id, data):
        sidh = (can_id >> 3) & 0xFF
        sidl = (can_id & 0x07) << 5
        dlc = len(data) & 0x0F

        self.write_register(0x31, sidh)
        self.write_register(0x32, sidl)
        self.write_register(0x35, dlc)

        for i, b in enumerate(data):
            self.write_register(0x36 + i, b)

        self.modify_register(0x30, 0x08, 0x08)

    def _read_rx_buffer(self, base_reg, flag_mask):
        sidh = self.read_register(base_reg + 1)
        sidl = self.read_register(base_reg + 2)
        dlc = self.read_register(base_reg + 5) & 0x0F
        if dlc > 8:
            dlc = 8
        can_id = (sidh << 3) | (sidl >> 5)
        data = bytearray(dlc)
        for i in range(dlc):
            data[i] = self.read_register(base_reg + 6 + i)
        self.modify_register(0x2C, flag_mask, 0x00)
        return can_id, bytes(data)

    def receive_message(self):
        intf = self.read_register(0x2C)
        if intf & 0x01:
            return self._read_rx_buffer(0x60, 0x01)
        if intf & 0x02:
            return self._read_rx_buffer(0x70, 0x02)
        return None, None
