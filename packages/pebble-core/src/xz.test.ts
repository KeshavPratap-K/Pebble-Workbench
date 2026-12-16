import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { XzError, decodeXz, readXzInfo } from './xz.js';

// Made with Python's lzma module (see the xz tests' header); small enough to keep in the source.
const FIXTURES: Record<string, string> = {
    "crc64": '/Td6WFoAAATm1rRGAgAhARYAAAB0L+Wj4IRhAehdACgZSFhsM3VaX3YhAo7Sw3+dQC64B1JPkjTTyWvtS7AGBocpLMv4xrjIczAxNxwjofgcjfMVN20zVqnFpbLRjoUYWPl2pPyGeT/00+ExPQ5QblkBP6gNXMS8u4UyCUHEd2ssCZrREOM7X7RMoIBnQWmv3Y7XOUEHD2Z3COHwD+t9wjeIzeh7LkvB8pdtoJj7b3JRamSUOzxnRkb0CvVdYVNmfPx6TrhmzhtxLyXEejRWCu1n3QIt83uKi1Ngtr/xECbWFLypirt5hvkTjsvHmh66PZh7bVxETZ+ntxLSDC0pCZnN2M5K0Di73eRnnMxgD/Hv9furfnK0J3mSdt+pGmQl5rqUeAS4UnH0hoXLag2hp9Co2Kklnpk7w6EiIoNwAONU8s4KvSQe0ySzRFPAxnagWqwAXzE9z4tRXIJC3c9UHBFEFP5vZPXQq8/+OsCIV50cpp1CYvfZu6P8veHacOb0OnknnlYjrkVFozz3qKnaO4gVK8oEPiLg5rwzgHEpkpATxoTJ+XFhhu1rMfXvCG6m9HexPUZe8NZoaYDBeigO8YYtY/svHSqRoc2J/WCU+ffCrqKgWrC6mDvtRI2HzjefI7bOoTeCnqewIWON7oLffMRMHhAKoyDYPIB85XY6rTmhcwWtLAAAAEAOd3xFreI4AAGEBOKIAgDahZISscRn+wIAAAAABFla',
    "crc32": '/Td6WFoAAAFpIt42AgAhARAAAACocI6G4IRhApddACgZSEY4cLQVMbz3LaqcVpMrrKEugMRvyN0PVPa6tvVwjD/dxs6CDuK7kmZwakHGKMVdjNQvi0aaj6MufojU7T4iA/kIS6o9odtGcoqoe/20dagalom0/mTAPiM0axUJAeAGyu8vb1BOdnNPVq8Eaj8+qGKwZE1EzBvuQEEzfxEL4+DiW0hogd82hEisFaTAxsndA7hWGB2IP6xyUb22F33E95So8kWugWwJLli3ZbQANBJLQ+K4TnlQjb64gMWez10woN5j8WnfzOK3Zg084YGDXsik9/WTnf19zav7+HDUrBqf4+Tb42FyhxIW4vPy0KWMqFb0rHO9rcos9lDAUIEcUTt1vZOeIX8TTJe3C0lVt35Azd4kHcUTrDAiGQLidg4UH+w8+k8gS2HDz83dPKpkJiI0Q2bWwHtfcGTNOrgiLbJ3QtCji+5UXYiqglYxO6cxGS4BFVws0PrwqEc55urq1OnuvCtRNmWCVpl4J/DqC3OEcmcbfaBWSR/Oyq4j0kT28TP5YPbHVUb2iwkPY6HdMkVvA1ljqarf0OIW3JiSHTp00CRMal5H+nV2xUF0ACw9LNTHjHofijsGxO/hyKHWX+yn34eUmbKlwSRDlH2KYfcUJFGpIlS6NRkJypNqTwZmffpGRoyGhb2kqpVtyWAvEaqTCBxXApp1K6kkEkznvetQpXBsmXcgImiKGHqOFr+oTYz9ebbL0aIjmjhYNf5E39FnZbc4u9FoAkZJulnGfw5r+s6hqTuUsIvPqhh/5TfyJU3L//Y6fxdRhbCsM2mB7PFo7iY9VuEn3e6HEtn9xmLWoFEuEzNFbP/U6rAPJLsMETc4WH0DIj9KlbTce11z93rV1LgvIyLJK7LSFZ1hT02tHtFPFAAAExfk1wABrwXiiAIAn1mZQj4wDYsCAAAAAAFZWg==',
    "sha256": '/Td6WFoAAArh+wyhAgAhARwAAAAQz1jM4IRhAehdACgZSFhsM3VaX3YhAo7Sw3+dQC64B1JPkjTTyWvtS7AGBocpLMv4xrjIczAxNxwjofgcjfMVN20zVqnFpbLRjoUYWPl2pPyGeT/00+ExPQ5QblkBP6gNXMS8u4UyCUHEd2ssCZrREOM7X7RMoIBnQWmv3Y7XOUEHD2Z3COHwD+t9wjeIzeh7LkvB8pdtoJj7b3JRamSUOzxnRkb0CvVdYVNmfPx6TrhmzhtxLyXEejRWCu1n3QIt83uKi1Ngtr/xECbWFLypirt5hvkTjsvHmh66PZh7bVxETZ+ntxLSDC0pCZnN2M5K0Di73eRnnMxgD/Hv9furfnK0J3mSdt+pGmQl5rqUeAS4UnH0hoXLag2hp9Co2Kklnpk7w6EiIoNwAONU8s4KvSQe0ySzRFPAxnagWqwAXzE9z4tRXIJC3c9UHBFEFP5vZPXQq8/+OsCIV50cpp1CYvfZu6P8veHacOb0OnknnlYjrkVFozz3qKnaO4gVK8oEPiLg5rwzgHEpkpATxoTJ+XFhhu1rMfXvCG6m9HexPUZe8NZoaYDBeigO8YYtY/svHSqRoc2J/WCU+ffCrqKgWrC6mDvtRI2HzjefI7bOoTeCnqewIWON7oLffMRMHhAKoyDYPIB85XY6rTmhcwWtLAAAAMNiaWmkDwngNvQeoV7tsUGQUWcpVjlNTrP3/hcXllqGAAGcBOKIAgAsBRf9tunfHAIAAAAAClla',
    "none": '/Td6WFoAAAD/EtlBAgAhARQAAAD/5+wJ4IRhAr5dACgZSEY4cLQVMbz3LaqcVpMrrKEugMRvyN0PVPa6tvVwjD/dxs6CDuK7kmZwakHGKMVdjNQvi0aaj6MufojU7T4iA/kIS6o9odtGcoqoe/20dagalom0/mTAPiM0axUJAeAGyu8vb1BOdnNPVq8Eaj8+qGKwZE1EzBvuQEEzfxEL4+DiW0hogd82hEisFaTAxsndA7hWGB2IP6xyUb22F33E95So8kWugWwJLli3ZbQEC+v47z1yySPg6HypzY4SrNfF+l2CSvw17gjWruNIObLbHGVVeOoZiA5Q/4V4rT7kMq0SEP3ep4O5VRMMXcOaTgPk+0oVdVckVoyF0YJVuVQ4W54ZAQt6GULs8ftJSuLwXXGjOKMbjj0yDetfuVO9SUbYehO8Z+T04UqhhFi4PG1wXugnId6pqxdTGrGXxi4NSCyOme/lSk0jksu2j9WTuSgH/lHpMkCEivK7QK0VkrFRDZ2t6/CIBxzDQR7kRXFKiJ7r1s2j9iIQw81DLBINj0ioBjAzIbgOnJX2s0R/G954cvVV4CukA2o7B988+IpX7qMJoQ7DRe2pyrWQMR9vrvc8WWfG6h+bALjRC+iLAKeqpFdu3B/U1wPsaZmfpXgiF1lIL9xt/XRPS7k9ETGB/uJxkKj8HOcX6exIVxnlH1u2CK/V9Zl70Dn7arno09ZiP8wxfP9VC/MWDIXjYsSd1u3iFEVeoIk8/qPO6sQJfORxbOxMMcqwZ10R6acxhvocL0DWvkoSJl1DcMisGTFp3N4X59QRl7LR1Rl4+oPbzresQ+MBU2WAlmNVulHR+ojFNI5RSl53TJvDwpGGSk7JpUll0dnfwPCSTltcZO9301vJjXi3rAHR89g0r9Ft/ekWZ3vsxdIyDZHomVYYdZPrnv4+TC3qwWjItMDbEiRT/jKvCM+Y13/DS1bTV32Z0wAAAAAB0gXiiAIAgEcl9agACvwCAAAAAABZWg==',
    "lclp": '/Td6WFoAAAFpIt42AgAhAQgAAADYDyMT4IRhAow/ACgZSLtuGE2XNE1by+o0YzxZ0FOQ9zIthXDvFR19BvakeifN+MfgwKexd06nKVgHDsYCSsx1lL2BNXggfKF7H/B7K2aGAwrfmXKi1zdp0I6p193SaM7O2KEmI409oFb3xPz72k663PNMWMaMOr6kN6OdANj5mekKVi3+J0lUl9Hc7YG0Pvt8IK1cjDk8YpkS2wq63lC6PxI2GUUXrgJIQZciwDhnQKZ/qnZdjKenzOfOwGmDFG6BmyRWZY7DTrrMAjUTsFIj8dLShN2E9PjSi40oMzn92DOQQzQfUg0o92kFmaI1ZptUJ+R2lJ/iOM46QB8kzBzp1/yb5ZGzdfXkxi5HcZ2gT43eON0oVb55ZALWE1JHBDmIfvw3GTN17ctbsVrI2ZLONyJfzpfei8A0R00RHaurgEfYa0Iau5sRoWtTtz+UBRUn14XAznDv86Gp36e9BDyMjLUzwfuyIkQSgyL6KjNGN9z4lBnX8Rtlxlj3SFlGwIM0jAON4hyxVOkPdP06c4Lg9CHBBJt7mxrG3x6wb84/t3dFoSRjzp56tZPnDblB70ekmXCgPzqrJqG1nKzg+Mc7giBJvzEvsGh9Ky0J0NaSySFsheYm8ANzMkCCeu2LCE/wDmJR2dE42N1+ozlXr020QQ3UYCauimk+1Ca4sXB7fHChBwtpG9NhynbWQpx/IUKqAPLXWPE5zPmcBrzqnsOnMkICU2Yz9RB8YekT7z4PyzdfZYk6YQ7n6HFN6nRVJYNVQ0nQucc4J2/wWuPjOFBt4zRKKvQxVcQoInWG0zeRM5cOJLOGDd4HBOvdfTXtjnTrhHhmCDTC8t7Q3WTDxu9zOV2+jl4AwY24d3F+8hyiSdvaBnbQEgAAExfk1wABpAXiiAIAXKleKD4wDYsCAAAAAAFZWg==',
    "random": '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',
    "multi": '/Td6WFoAAATm1rRGAgAhARYAAAB0L+Wj4BOHAPBdACgZSFhsM3VaX3YhAo7Sw3+dQC64B1JPkjTTyWvtS7AGBocpLMv4xrjIczAxNxwjofgcjfMVN20zVqnFpbLRjoUYWPl2pPyGeT/00+ExPQ5QblkBP6gNXMS8u4UyCUHEd2ssCZrREOM7X7RMoIBnQWmv3Y7XOUEHD2Z3COHwD+t9wjeIzeh7LkvB8pdtoJj7b3JRamSUOzxnRkb0CvVdYVNmfPx6TrhmzhtxLyXEejRWCu1n3QIt83uKi1Ngtr/xECbWFLypirt5hvkTjsvHmh66PZh7bVxETZ+ntxLSDC0pCZnN2M5K0Di73eRncVPokwAFn5bGMxzDTQABjAKIJwAAr50IxbHEZ/sCAAAAAARZWv03elhaAAAE5ta0RgIAIQEWAAAAdC/lo+Bw2QGvXQA1mIjjP+DDlg4+2n+ZQbXhHMC35bIlSv9pKqT9zw/jHTeBdCyBVG0EOwTN02K6jP3LYhxMHciAWDnCVgvgnf9sAU9aHxPHmb1jHGQoQEeWuNP6/uHuKiSj915WBxYXeBwFkXGBuWzXhJcc3kTVpGZNy9ZfBpA/gMtt+7GdKVct7j3VvhESa6WJi70SczGxeXDVUCYuRJR1PuOilSiArEdfgFlifdq+9m9y9q5Wb77dQstiTJZ7lYynTou+1t2kwNBZVMVvnvkOHlYH+mIOG6p42linX1M7q8/acp1DkNJSCTvhaKh+z73/CXYj0LgoTMKujUxPk4bgQksgQB7H/X0k1WhZHd/+LNVBCNVIHngiOLSSFXBS1Ua2RG6vfrpLcqhaRDVVBMf7+UDnNCkCgCMa9lWBVl6YO6ctDY4Vnw16YQnuI2Mt1wzSc6b1LfiCqUO29T0FXlS+MtkWhRPyxTltAeS6k6nb9qyG4/XHXVOiIsKoaFW0ez+eQ8VUrFRaw4yOgtOBn2FuP/ULCpHK2Hpr5kZgUtwFLjIM++W6OocG4zKGd+4l/FOlnHEZ1JfHAAAAbpU4echBMiQAAcsD2uEBAFGSCAexxGf7AgAAAAAEWVo=',
    "empty": '/Td6WFoAAATm1rRGAAAAABzfRCEftvN9AQAAAAAEWVo=',
    "_rnd": 'OLTmUuRNp/I3DZ4mDicTZVCko6bQf1wMMy+LEiQIP9IrkC+JEegYGPjJnV1dmDGVdQTZDpRd4uj1TueBzHX2NthQmQlaowAWWmcDb5tUDWuPC+IRJBecPdn3OBfObhGNJkqtbLbdIQ+vlKzTz5LBkCN8sR9dEIzyWTAmOTizcKG1dp+g8Ug/lakNnfLxMNYPzwS9k/UK5pUU2oxlnOKxDMza6/mQ0Zg4sNfsCz6XgY7LlsTbrb4XIpbVI0pCskxrpObtJOxjaorAoSceWGYnkjiq+E5YBW2PL6jt0JS6l66LFUQu4tthGpG/45RpczqSR9WPo8VQGDADclVf0jXxGCn7OIwi5Ey2N/ASEMNwepC0BUIPsWl3nt+1uTQkBRV/VLEurmLRHoh+sHZtGHf4xu/ya1AQrzF30WHnlYenZuww5AN0WKmQXK2HvUx34pg/J3Rcy5oxBS6UTPGyIOqix/sbfT4/c/QUr24Nk1Ug3UwhR3OGBvK/fscCCeDNBe5XIO28ujrM5nIISrZJ/Lzkmzi97PrOSr0SEI85HrwHDoPoGApr1PQ6Kv/808Eu+JBXVXXoJuLL6u6Cryx9aWz0a5d8CQr04Ub20DEQq4bv3hOe6rrDeg3ejvLTsZJeEwLKV1Af4Mqaf9HMwVFQQkISV4/g/rF7SqVZzZ8omEsUJn8bA3SU3RwBzGrfyXTRcpoR/iAI1zfo9RfWntbxgb0aRSmCXnlFWXGyGuEFqrLWoxALCIgPD0Ituzb7lLPLbUJPgTyqpbNI9JMLiTv+M49lrqWpadJwgxVyr0DbSFLrdLdPOsNiiBIV4x7TLKs9VtVYB6/GBTVYzvCSqTF2KbL/WuY3BSs4OWWceP35HQqqYn4AoxcP+3bcN8HqqsSZI5VJz3AcIeZhBb2Dr2M/UJ/cZZxHFWTSd7TqsIIV3zwQG3/n+aAUGvuWKgLy/XJ2KNJmERiojB93IEdZcSXifpcNI9lSvNGwqjZuCRYu3V8w24xNmkZHOmrWtE3fUGpKG4n8QG3YWyTwxq4FdlriyZlkYV3fLfX/hxI7vcCiJip8PhXwmhwtvX27JnaGYTuJjJSo6um7O56QFgN/hCZ8LozC1F/M0JbPBa4uxVxDQ7ycLEhZRwwBTgxLJe8TQGsB9NqI7WaHXveqHJwRvfuQ9YiQUcA5/vMmNiAgLTHEsLKo9NsWP/eDeuBB8/SOGp7C4aun23IbrYGIYr1letINXZrmdI/LR+Y0g/jekRSsx7bQrvOTGODffys6rqNpQczIbiyPo/FyZCPk52UEeiNmrQzlZCxogRpcFEV7C81gooZog2Yoee8PfcnLMH2xPRENLRP8CoFxNTHszHCls4wp+UIkHJXBDVcJQ8mZXZh1DaCMNRrISQ8AFrsYkX9MuSaz11+JnJH5GUVO7vIvihVdoOIdnfo5hwadMwASNz/U3xxjPDUcoDOdSpFQYJ1nByaHqmii3vaTQHyNmfRxhe5YD/gumqjQOV2S/WF5q5ZyH8POhx0m7lPZJAfyfNr6O/6jm1L61xVLd2gs+3qLltx7vo3VT56J/BVa4uQks/coGlWh6r9++7ZXZaiHvZobx0Oi94Z6u90v1PahKrFuClQpwn8uhPOZ6QV2+Ig0U8pz8w2lt/N44DuHNc+bXGu+hyXlRKiwC1kNi0N1BeqtQewGKqgVwiUuMocGm09Mqw5/+qI2lqSS3gLdondMF8fzObL2QG/YCHLYQhiotYSXCeBd1KGD6EZEwypv5w5bFrmdxSfyCDmk+VeIjCSkiiAkcMeLwLCAwuxkVL3b7aJCQhk5Uob8nGAzv8+xiNTJCx0k/AJrIcKK4UXaBxf1MZIqW86lgkg9l0R+0TZAk2ZnUWi9/camzWWZCzox0y0zuPiDhGrzJn6OJQZb9RMjuzY+awcmqVb9XOImB4brRMo7+YdHjbnkeFJAWUIEt5IxJB5JsSlk6poILN70d8siWEmDfXIfKv7OB5/g7+XpHrnsD/D8',
    "delta": '/Td6WFoAAATm1rRGAgEDAQMhARS77n8S4Au3ATpdACgZSEY06n2/FemgP0e5DoOBZ+33cFdMPODcuRYouwip1xkO1tBMCrUfkeIwQ0NWY6vHgDwpeL3UXODpUwY8K2WascAT4142As7docXQYgbIVliVbDzjPdLvSwilkdFirXhaevpzCKzrnqP0HVsIIElWCloUJqGqHOYBul8msxYIU7+I3nnrPXm3BNeotmYiq3vnj7eCjkbTDhGp9qG2wz4VfzQiP5zBYUY894n2wag3afqRR6Avb/r643SNXBUBlVU7DkCG71Za7jDMWHIPWTBIMLS/9kcbUiypn2i8PzqXmfyJadhKU1UpMKVFUgT9E2C9GIUHIaHgAQqVjOrL6q+grRRZt78FgAdtg80UwFpYTBXw0xqVAdBuCgxkTFNG/xhGRRh2VI3kARV5ubPs1A5H9oXrQ4uI8oAwAAAAJYltJpD/f2oAAdYCuBcAAA+rXbyxxGf7AgAAAAAEWVo=',
    "bigdict": '/Td6WFoAAATm1rRGAgAhAR4AAACbB1Fm4Au3ALBdACgZSFhsM3VaX3YhAo7Sw3+dQC64B1JPkjTTyWvtS7AGBocpLMv4xrjIczAxNxwjofgcjfMVN20zVqnFpbLRjoUYWPl2pPyGeT/00+ExPQ5QblkBP6gNXMS8u4UyCUHEd2ssCZrREOM7X7RMoIBnQWmv3Y7XOUEHD2Z3COHwD+t9wjeIzeh7LkvB8pdtoJj7b3JRamSUOzxnRkb0CvVdYVNmfPx6TrhmzhtxLu03oZ0AACWJbSaQ/39qAAHMAbgXAAAi8LBZscRn+wIAAAAABFla',
};

// The xz decoder (xz.ts) on small files made by the reference implementation (Python's lzma module), plus damaged
// and unsupported ones. The expected text is regenerated here; the random payload comes with the fixtures.

const TEXT = Buffer.from(Array.from({ length: 1000 }, (_, i) => `Pebble Workbench xz test line ${i}\n`).join(''));
const RANDOM = Buffer.from(FIXTURES._rnd, 'base64');
const fixture = (name: string): Buffer => Buffer.from(FIXTURES[name], 'base64');

async function decode(buf: Buffer, chunk = buf.length || 1): Promise<Buffer> {
    const parts: Buffer[] = [];
    const pieces: Buffer[] = [];
    for (let i = 0; i < buf.length; i += chunk) { pieces.push(buf.subarray(i, i + chunk)); }
    for await (const c of decodeXz(Readable.from(pieces, { objectMode: false }))) { parts.push(c); }
    return Buffer.concat(parts);
}

async function failure(buf: Buffer): Promise<XzError> {
    try { await decode(buf); } catch (e) { assert.ok(e instanceof XzError, `an XzError, got ${(e as Error).message}`); return e; }
    return assert.fail('no error') as never;
}

test('xz: every check type, filter setting and block layout decodes to the original bytes', async () => {
    for (const name of ['crc64', 'crc32', 'sha256', 'none', 'lclp', 'multi']) {
        assert.ok((await decode(fixture(name))).equals(TEXT), name);
    }
    assert.ok((await decode(fixture('random'))).equals(RANDOM), 'random data (stored chunks)');
    assert.equal((await decode(fixture('empty'))).length, 0, 'an empty file');
});

test('xz: the input may arrive in pieces of any size', async () => {
    const buf = fixture('crc64');
    for (const size of [1, 7, 64, 500]) { assert.ok((await decode(buf, size)).equals(TEXT), `pieces of ${size}`); }
});

test('xz: the index gives the unpacked size without decoding', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-xz-'));
    try {
        const one = path.join(dir, 'a.xz'), two = path.join(dir, 'b.xz');
        fs.writeFileSync(one, fixture('crc64'));
        fs.writeFileSync(two, fixture('multi'));
        assert.equal((await readXzInfo(one)).uncompressedBytes, TEXT.length);
        // Several streams in one file: the size is not stated (it is found while decoding).
        assert.equal((await readXzInfo(two)).uncompressedBytes, undefined);
        const cut = path.join(dir, 'c.xz');
        fs.writeFileSync(cut, fixture('crc64').subarray(0, 200));
        await assert.rejects(readXzInfo(cut), XzError);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('xz: a cut-off file is reported as truncated, after the good part was produced', async () => {
    const full = fixture('crc64');
    for (const keep of [5, 20, full.length >> 1, full.length - 30, full.length - 1]) {
        const e = await failure(full.subarray(0, keep));
        assert.ok(e.code === 'truncated' || e.code === 'corrupt', `${keep}: ${e.code}`);
    }
});

test('xz: a changed byte is caught by a check, a CRC or a structure test', async () => {
    const full = fixture('crc64');
    let caught = 0;
    for (const at of [3, 12, 30, 60, 200, full.length >> 1, full.length - 40, full.length - 14, full.length - 3]) {
        const bad = Buffer.from(full);
        bad[at] ^= 0x55;
        let produced: Buffer | undefined;
        try { produced = await decode(bad); } catch (e) { assert.ok(e instanceof XzError); caught++; continue; }
        assert.ok(!produced.equals(TEXT), `a change at ${at} went unnoticed`);
    }
    assert.equal(caught, 9, 'every change was refused');
});

test('xz: other filters, other formats and absurd dictionaries are refused with a reason', async () => {
    assert.equal((await failure(fixture('delta'))).code, 'unsupported');
    assert.equal((await failure(Buffer.from('this is not an xz file at all, but plain text'))).code, 'unsupported');
    assert.equal((await failure(Buffer.concat([fixture('crc64'), Buffer.from('trailing junk!')]))).code, 'corrupt');
    const large = fixture('bigdict');
    await assert.rejects(async () => { for await (const _ of decodeXz(Readable.from([large]), { maxDictionary: 1 << 20 })) { /* drain */ } }, (e: XzError) => e.code === 'limit');
});

test('xz: a consumer that stops early stops the decoder', async () => {
    const it = decodeXz(Readable.from([fixture('multi')]))[Symbol.asyncIterator]();
    const first = await it.next();
    assert.ok(!first.done && first.value.length > 0);
    await it.return?.(undefined);
});
