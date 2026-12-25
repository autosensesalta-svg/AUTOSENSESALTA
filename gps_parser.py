class MicropyGPS:
    def __init__(self):
        self.latitude = [0, 0.0, 'N']
        self.longitude = [0, 0.0, 'W']
        self.speed = [0.0, 0.0, 0.0] # knots, mph, kph
        self.satellites_in_use = 0
        self.valid = False
        
    def update(self, char):
        # Parser rapido para sentencias NMEA basicas
        pass

def parse_nmea(line):
    # Formato RMC: $GPRMC,hhmmss.ss,A,llll.ll,a,yyyyy.yy,a,x.x,x.x,ddmmyy,,,a*hh
    try:
        parts = line.split(',')
        if parts[0] in ('$GPRMC', '$GNRMC'):
            valid = (parts[2] == 'A')
            if valid:
                # Latitud
                raw_lat = float(parts[3])
                lat_deg = int(raw_lat / 100)
                lat_min = raw_lat - (lat_deg * 100)
                lat = lat_deg + (lat_min / 60)
                if parts[4] == 'S': lat = -lat
                
                # Longitud
                raw_lon = float(parts[5])
                lon_deg = int(raw_lon / 100)
                lon_min = raw_lon - (lon_deg * 100)
                lon = lon_deg + (lon_min / 60)
                if parts[6] == 'W': lon = -lon
                
                # Velocidad en Nudos a Km/h
                speed_knots = float(parts[7]) if parts[7] else 0.0
                speed_kmh = speed_knots * 1.852
                return {'valid': True, 'lat': lat, 'lon': lon, 'speed': speed_kmh}
            else:
                return {'valid': False, 'lat': 0.0, 'lon': 0.0, 'speed': 0.0}
    except:
        pass
    return None
