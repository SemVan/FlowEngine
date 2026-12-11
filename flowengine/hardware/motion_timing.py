"""верхняя оценка времени хода по ограничениям самой платы"""
import math
import re

from flowengine.errors import ControllerError


def motion_budget(segments, starts, settings, override):
    def values(code):
        line = next((line for line in settings if re.search(rf"\b{code}\b", line)), "")
        return {a: float(v) for a, v in re.findall(r"([A-Z])([0-9.]+)", line)}

    speeds, accelerations, planner = values("M203"), values("M201"), values("M204")
    factor = re.search(r"FR:\s*([0-9.]+)%", " ".join(override))
    if not factor or float(factor[1]) <= 0 or not all(planner.get(a, 0) > 0 for a in ("P", "T")):
        raise ControllerError("Не удалось прочитать M220/M204 перед непрерывным ходом")
    current, total = dict(starts), .25
    for segment in segments:
        deltas = {a: target - current[a] for a, target in segment["targets"].items()}
        length = math.sqrt(sum(d * d for d in deltas.values()))
        if not length:
            continue
        velocity = segment["feedrate"] / 60 * float(factor[1]) / 100
        accel = min(planner["P"], planner["T"])
        for axis, delta in deltas.items():
            if not delta:
                continue
            if speeds.get(axis, 0) <= 0 or accelerations.get(axis, 0) <= 0:
                raise ControllerError(f"{axis}: отсутствуют ограничения M203/M201")
            ratio = abs(delta) / length
            velocity = min(velocity, speeds[axis] / ratio)
            accel = min(accel, accelerations[axis] / ratio)
        total += length / velocity + velocity / accel if length >= velocity ** 2 / accel else 2 * math.sqrt(length / accel)
        current.update(segment["targets"])
    return total
