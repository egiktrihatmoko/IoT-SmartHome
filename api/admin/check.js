module.exports = async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");

    if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return res.status(405).json({
            success: false,
            message: "Method tidak diizinkan."
        });
    }

    const url = process.env.UPSTASH_REDIS_REST_URL;
    const token = process.env.UPSTASH_REDIS_REST_TOKEN;

    if (!url || !token) {
        return res.status(500).json({
            success: false,
            message: "Konfigurasi database belum lengkap."
        });
    }

    const redisUrl = url.replace(/\/+$/, "");

    async function redisCommand(...command) {
        const response = await fetch(redisUrl, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify(command),
            cache: "no-store"
        });

        const data = await response.json();

        if (!response.ok || data.error) {
            throw new Error("Perintah Redis gagal dijalankan");
        }

        return data.result;
    }

    function parseRedisJson(value) {
        if (!value) return null;
        try {
            return typeof value === "string" ? JSON.parse(value) : value;
        } catch {
            return null;
        }
    }

    try {
        // 1. Validasi sesi admin sama seperti check.js
        const cookie = req.headers.cookie || "";
        const match = cookie.match(
            /(?:^|;\s*)admin_session=([a-f0-9]{64})(?:;|$)/
        );

        if (!match) {
            return res.status(401).json({
                success: false,
                message: "Belum login."
            });
        }

        const sessionToken = match[1];
        const rawSession = await redisCommand("GET", `admin_session:${sessionToken}`);
        const session = parseRedisJson(rawSession);

        if (
            !session ||
            session.role !== "admin" ||
            typeof session.email !== "string"
        ) {
            return res.status(401).json({
                success: false,
                message: "Sesi tidak valid."
            });
        }

        // 2. Scan seluruh key akun pengguna (user_account:*)
        let cursor = "0";
        const accountKeys = new Set();

        do {
            const scanResult = await redisCommand(
                "SCAN",
                cursor,
                "MATCH",
                "user_account:*",
                "COUNT",
                "100"
            );

            if (!Array.isArray(scanResult) || scanResult.length < 2) {
                break;
            }

            cursor = String(scanResult[0]);
            const keys = Array.isArray(scanResult[1]) ? scanResult[1] : [];

            for (const key of keys) {
                accountKeys.add(key);
            }
        } while (cursor !== "0");

        // 3. Ambil data tiap akun tanpa mengirim passwordHash
        const users = [];

        for (const key of accountKeys) {
            const rawAccount = await redisCommand("GET", key);
            const account = parseRedisJson(rawAccount);

            if (!account || typeof account !== "object") continue;

            const hasPassword = Boolean(account.passwordHash);
            const hasGooglePhoto =
                typeof account.picture === "string" &&
                account.picture.includes("googleusercontent.com");

            const provider = hasPassword
                ? "Email & Password"
                : hasGooglePhoto || account.name === "User Google"
                    ? "Google"
                    : "Email";

            users.push({
                name: account.name || "",
                email: account.email || key.replace(/^user_account:/, ""),
                role: account.role || "user",
                provider,
                createdAt: account.createdAt || null
            });
        }

        users.sort((a, b) => {
            const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
            const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
            if (timeB !== timeA) return timeB - timeA;
            return String(a.email).localeCompare(String(b.email));
        });

        return res.status(200).json({
            success: true,
            total: users.length,
            users
        });
    } catch (error) {
        console.error("ADMIN_USERS_ERROR:", error);

        return res.status(500).json({
            success: false,
            message: "Gagal mengambil data pengguna."
        });
    }
};
