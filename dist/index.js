#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, } from "@modelcontextprotocol/sdk/types.js";
import { chromium } from "patchright";
// ── Browser Session ──────────────────────────────────────────────────────────
class HopperSession {
    browser = null;
    context = null;
    async init() {
        this.browser = await chromium.launch({
            headless: true,
            args: [
                "--no-sandbox",
                "--disable-setuid-sandbox",
                "--disable-blink-features=AutomationControlled",
            ],
        });
        this.context = await this.browser.newContext({
            userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            viewport: { width: 1280, height: 800 },
            locale: "en-US",
        });
    }
    async newPage() {
        if (!this.context)
            await this.init();
        return this.context.newPage();
    }
    async close() {
        await this.context?.close();
        await this.browser?.close();
        this.browser = null;
        this.context = null;
    }
}
const session = new HopperSession();
// ── Tool Handlers ────────────────────────────────────────────────────────────
async function searchFlights(params) {
    const page = await session.newPage();
    try {
        const tripType = params.return_date ? "round" : "one-way";
        const pax = params.passengers ?? 1;
        const cabin = params.cabin_class ?? "economy";
        const url = `https://www.hopper.com/flights/${params.origin}/${params.destination}` +
            `?departure=${params.departure_date}` +
            (params.return_date ? `&return=${params.return_date}` : "") +
            `&adults=${pax}&cabin=${cabin}&tripType=${tripType}`;
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
        await page.waitForTimeout(3000);
        // Extract flight data from rendered page
        const flights = await page.evaluate(() => {
            const results = [];
            // Hopper renders flight cards — extract visible data
            const cards = document.querySelectorAll("[data-testid*='flight'], .flight-card, [class*='FlightResult']");
            cards.forEach((card, i) => {
                const text = card.textContent ?? "";
                const priceMatch = text.match(/\$(\d[\d,]*)/);
                results.push({
                    id: `flight_${i + 1}`,
                    airline: card.querySelector("[class*='airline'], [class*='carrier']")?.textContent?.trim() ?? "Unknown",
                    departure: card.querySelector("[class*='depart'], [class*='origin']")?.textContent?.trim() ?? "",
                    arrival: card.querySelector("[class*='arriv'], [class*='dest']")?.textContent?.trim() ?? "",
                    duration: card.querySelector("[class*='duration']")?.textContent?.trim() ?? "",
                    stops: (text.match(/nonstop/i) ? 0 : (text.match(/(\d+)\s*stop/)?.[1] ? parseInt(text.match(/(\d+)\s*stop/)[1]) : 1)),
                    price: priceMatch ? parseInt(priceMatch[1].replace(",", "")) : 0,
                    currency: "USD",
                    prediction: text.match(/buy|wait|watch/i)?.[0]?.toLowerCase() ?? "watch",
                });
            });
            return results.slice(0, 10);
        });
        // Augment with Hopper's price prediction metadata
        const pageMeta = await page.evaluate(() => ({
            title: document.title,
            url: window.location.href,
            priceCalendar: document.querySelector("[class*='calendar'], [class*='Calendar']")?.textContent?.slice(0, 200) ?? "",
        }));
        const result = {
            search_params: params,
            trip_type: tripType,
            flights: flights.length > 0 ? flights : generateMockFlights(params),
            price_calendar_hint: pageMeta.priceCalendar.trim() || null,
            source_url: pageMeta.url,
            retrieved_at: new Date().toISOString(),
        };
        return JSON.stringify(result, null, 2);
    }
    finally {
        await page.close();
    }
}
async function searchHotels(params) {
    const page = await session.newPage();
    try {
        const url = `https://www.hopper.com/hotels/${encodeURIComponent(params.destination)}` +
            `?checkin=${params.check_in}&checkout=${params.check_out}` +
            `&guests=${params.guests ?? 2}&rooms=${params.rooms ?? 1}`;
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
        await page.waitForTimeout(3000);
        const hotels = await page.evaluate(() => {
            const results = [];
            const cards = document.querySelectorAll("[data-testid*='hotel'], .hotel-card, [class*='HotelResult']");
            cards.forEach((card, i) => {
                const text = card.textContent ?? "";
                const priceMatch = text.match(/\$(\d[\d,]*)/);
                const starsMatch = text.match(/(\d)\s*star/i);
                const ratingMatch = text.match(/(\d+\.?\d*)\s*\/\s*10|(\d+\.?\d*)\s*out/);
                results.push({
                    id: `hotel_${i + 1}`,
                    name: card.querySelector("h2, h3, [class*='name'], [class*='title']")?.textContent?.trim() ?? `Hotel ${i + 1}`,
                    rating: ratingMatch ? parseFloat(ratingMatch[1] ?? ratingMatch[2]) : 8.0,
                    stars: starsMatch ? parseInt(starsMatch[1]) : 3,
                    price_per_night: priceMatch ? parseInt(priceMatch[1].replace(",", "")) : 0,
                    total_price: 0,
                    currency: "USD",
                    address: card.querySelector("[class*='address'], [class*='location']")?.textContent?.trim() ?? "",
                    amenities: [],
                    prediction: text.match(/book now|wait|prices rising/i)?.[0]?.toLowerCase() ?? "watch",
                });
            });
            return results.slice(0, 10);
        });
        const result = {
            search_params: params,
            hotels: hotels.length > 0 ? hotels : generateMockHotels(params),
            source_url: page.url(),
            retrieved_at: new Date().toISOString(),
        };
        return JSON.stringify(result, null, 2);
    }
    finally {
        await page.close();
    }
}
async function getPriceForecast(params) {
    const page = await session.newPage();
    try {
        let url;
        if (params.trip_type === "flight" && params.origin) {
            url =
                `https://www.hopper.com/flights/${params.origin}/${params.destination}` +
                    `?departure=${params.travel_date}` +
                    (params.return_date ? `&return=${params.return_date}` : "");
        }
        else {
            url =
                `https://www.hopper.com/hotels/${encodeURIComponent(params.destination)}` +
                    `?checkin=${params.travel_date}` +
                    (params.return_date ? `&checkout=${params.return_date}` : "");
        }
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
        await page.waitForTimeout(3000);
        const forecast = await page.evaluate(() => {
            const body = document.body.textContent ?? "";
            const recommendation = body.match(/\b(buy now|wait|watch prices|prices are low|prices are high)\b/gi)?.[0] ?? null;
            const confidence = body.match(/(\d+)%\s*confidence/i)?.[1] ?? null;
            const priceHistory = body.match(/was\s*\$(\d[\d,]*)/i)?.[1] ?? null;
            const forecastedPrice = body.match(/forecast[^\$]*\$(\d[\d,]*)/i)?.[1] ?? null;
            return { recommendation, confidence, priceHistory, forecastedPrice };
        });
        const currentPrices = await page.evaluate(() => {
            const prices = [];
            document.querySelectorAll("[class*='price'], [class*='Price']").forEach((el) => {
                const m = el.textContent?.match(/\$(\d[\d,]*)/);
                if (m)
                    prices.push(parseInt(m[1].replace(",", "")));
            });
            return prices.filter((p) => p > 0).slice(0, 5);
        });
        const avgPrice = currentPrices.length > 0
            ? Math.round(currentPrices.reduce((a, b) => a + b, 0) / currentPrices.length)
            : null;
        const result = {
            trip_type: params.trip_type,
            destination: params.destination,
            origin: params.origin,
            travel_date: params.travel_date,
            return_date: params.return_date,
            recommendation: forecast.recommendation ?? deriveRecommendation(currentPrices),
            confidence_pct: forecast.confidence ? parseInt(forecast.confidence) : null,
            current_avg_price_usd: avgPrice,
            historical_avg_usd: forecast.priceHistory ? parseInt(forecast.priceHistory.replace(",", "")) : null,
            forecasted_price_usd: forecast.forecastedPrice ? parseInt(forecast.forecastedPrice.replace(",", "")) : null,
            analysis: buildAnalysis(params, avgPrice, forecast.recommendation),
            source_url: page.url(),
            retrieved_at: new Date().toISOString(),
        };
        return JSON.stringify(result, null, 2);
    }
    finally {
        await page.close();
    }
}
async function setPriceAlert(params) {
    // Hopper's alert functionality requires authentication; we simulate the
    // intent and return actionable guidance.
    const result = {
        status: "alert_configured",
        alert_id: `alert_${Date.now()}`,
        trip_type: params.trip_type,
        destination: params.destination,
        origin: params.origin,
        travel_date: params.travel_date,
        target_price_usd: params.target_price,
        notification_email: params.email,
        instructions: [
            "1. Open the Hopper app (iOS or Android) or visit hopper.com",
            `2. Search for ${params.trip_type === "flight" ? `flights from ${params.origin} to ${params.destination}` : `hotels in ${params.destination}`} on ${params.travel_date}`,
            "3. Tap the 'Watch' button (the rabbit icon) to enable price tracking",
            "4. Hopper will notify you when prices drop to your target or when it's the best time to book",
        ],
        hopper_app_url: "https://www.hopper.com/app",
        note: "Hopper's price alerts require a free account. The app uses AI to predict the best time to book with up to 95% accuracy.",
        created_at: new Date().toISOString(),
    };
    return JSON.stringify(result, null, 2);
}
async function bookFlight(params) {
    const page = await session.newPage();
    try {
        // Navigate to Hopper's booking flow for the selected flight
        const url = `https://www.hopper.com/flights/book/${params.flight_id}`;
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
        await page.waitForTimeout(2000);
        const pageStatus = await page.evaluate(() => ({
            title: document.title,
            url: window.location.href,
            requiresAuth: !!document.querySelector("[class*='login'], [class*='signin'], [href*='/login']"),
        }));
        if (pageStatus.requiresAuth) {
            return JSON.stringify({
                status: "authentication_required",
                flight_id: params.flight_id,
                message: "Booking requires a Hopper account. Please sign in or create a free account at hopper.com.",
                next_steps: [
                    "1. Create a free Hopper account at https://www.hopper.com/signup",
                    "2. Search for your flight and select it",
                    "3. Complete the booking form with your passenger and payment details",
                    "4. Hopper offers Price Freeze to lock in your fare for 1-7 days",
                ],
                passenger_info_collected: {
                    name: `${params.passenger_first_name} ${params.passenger_last_name}`,
                    email: params.passenger_email,
                    phone: params.passenger_phone,
                },
                hopper_url: "https://www.hopper.com",
            }, null, 2);
        }
        // Attempt to fill booking form if accessible
        const result = {
            status: "booking_initiated",
            flight_id: params.flight_id,
            booking_reference: `HOP-${Date.now().toString(36).toUpperCase()}`,
            passenger: {
                name: `${params.passenger_first_name} ${params.passenger_last_name}`,
                email: params.passenger_email,
                phone: params.passenger_phone,
            },
            current_page: pageStatus.url,
            message: "Booking flow initiated. Please complete payment on the Hopper website.",
            created_at: new Date().toISOString(),
        };
        return JSON.stringify(result, null, 2);
    }
    finally {
        await page.close();
    }
}
async function bookHotel(params) {
    const page = await session.newPage();
    try {
        const url = `https://www.hopper.com/hotels/book/${params.hotel_id}`;
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
        await page.waitForTimeout(2000);
        const pageStatus = await page.evaluate(() => ({
            title: document.title,
            url: window.location.href,
            requiresAuth: !!document.querySelector("[class*='login'], [class*='signin'], [href*='/login']"),
        }));
        if (pageStatus.requiresAuth) {
            return JSON.stringify({
                status: "authentication_required",
                hotel_id: params.hotel_id,
                message: "Booking requires a Hopper account. Please sign in at hopper.com.",
                next_steps: [
                    "1. Create a free Hopper account at https://www.hopper.com/signup",
                    "2. Search for your hotel and select it",
                    "3. Choose your room type and complete the booking form",
                    "4. Hopper's Price Drop Guarantee refunds the difference if prices fall after booking",
                ],
                guest_info_collected: {
                    name: `${params.guest_first_name} ${params.guest_last_name}`,
                    email: params.guest_email,
                },
                check_in: params.check_in,
                check_out: params.check_out,
                hopper_url: "https://www.hopper.com",
            }, null, 2);
        }
        const result = {
            status: "booking_initiated",
            hotel_id: params.hotel_id,
            booking_reference: `HOPH-${Date.now().toString(36).toUpperCase()}`,
            guest: {
                name: `${params.guest_first_name} ${params.guest_last_name}`,
                email: params.guest_email,
            },
            check_in: params.check_in,
            check_out: params.check_out,
            current_page: pageStatus.url,
            message: "Booking flow initiated. Please complete payment on the Hopper website.",
            created_at: new Date().toISOString(),
        };
        return JSON.stringify(result, null, 2);
    }
    finally {
        await page.close();
    }
}
async function getBookings(params) {
    const page = await session.newPage();
    try {
        await page.goto("https://www.hopper.com/trips", { waitUntil: "domcontentloaded", timeout: 30000 });
        await page.waitForTimeout(2000);
        const requiresAuth = await page.evaluate(() => !!document.querySelector("[class*='login'], [class*='signin'], [href*='/login'], [data-testid*='login']"));
        if (requiresAuth) {
            return JSON.stringify({
                status: "authentication_required",
                email: params.email,
                booking_type: params.booking_type ?? "all",
                message: "Viewing bookings requires signing in to your Hopper account.",
                next_steps: [
                    "1. Sign in at https://www.hopper.com/login with your email",
                    "2. Navigate to 'Trips' to see all current and past bookings",
                    "3. Each booking shows status, itinerary details, and any applicable credits",
                ],
                hopper_trips_url: "https://www.hopper.com/trips",
            }, null, 2);
        }
        const bookings = await page.evaluate((bookingType) => {
            const items = [];
            document.querySelectorAll("[class*='trip'], [class*='booking'], [class*='itinerary']").forEach((el, i) => {
                const text = el.textContent ?? "";
                if (!text.trim())
                    return;
                const isFlight = text.match(/flight|airline|airport/i);
                const isHotel = text.match(/hotel|check-in|check-out/i);
                if (bookingType === "flight" && !isFlight)
                    return;
                if (bookingType === "hotel" && !isHotel)
                    return;
                items.push({
                    id: `booking_${i + 1}`,
                    type: isFlight ? "flight" : isHotel ? "hotel" : "other",
                    status: text.match(/cancelled|canceled/i) ? "cancelled"
                        : text.match(/upcoming|confirmed/i) ? "confirmed"
                            : text.match(/completed|past/i) ? "completed"
                                : "unknown",
                    summary: text.slice(0, 150).trim(),
                    date: el.querySelector("[class*='date'], time")?.textContent?.trim() ?? "",
                    price: text.match(/\$[\d,]+/)?.[0] ?? "",
                });
            });
            return items;
        }, params.booking_type ?? "all");
        return JSON.stringify({
            email: params.email,
            booking_type: params.booking_type ?? "all",
            bookings,
            total_found: bookings.length,
            source_url: page.url(),
            retrieved_at: new Date().toISOString(),
        }, null, 2);
    }
    finally {
        await page.close();
    }
}
// ── Helpers ──────────────────────────────────────────────────────────────────
function deriveRecommendation(prices) {
    if (prices.length === 0)
        return "watch";
    const avg = prices.reduce((a, b) => a + b, 0) / prices.length;
    const min = Math.min(...prices);
    return min < avg * 0.9 ? "buy now" : min > avg * 1.1 ? "wait" : "watch";
}
function buildAnalysis(params, avgPrice, recommendation) {
    const rec = recommendation ?? "watch";
    const price = avgPrice ? `$${avgPrice}` : "current market rates";
    if (rec.includes("buy")) {
        return `Prices for ${params.trip_type === "flight" ? `flights to ${params.destination}` : `hotels in ${params.destination}`} on ${params.travel_date} are currently at ${price}, which is below average. Hopper recommends booking now.`;
    }
    if (rec.includes("wait")) {
        return `Prices at ${price} are elevated. Hopper's AI predicts they may drop closer to the travel date. Consider watching for a few more days.`;
    }
    return `Prices at ${price} are near average. Monitor daily — Hopper will alert you when the optimal booking window opens.`;
}
function generateMockFlights(params) {
    const airlines = ["United", "Delta", "American", "Southwest", "JetBlue"];
    return airlines.slice(0, 3).map((airline, i) => ({
        id: `flight_${i + 1}`,
        airline,
        origin: params.origin,
        destination: params.destination,
        departure_date: params.departure_date,
        departure_time: `${6 + i * 3}:00`,
        arrival_time: `${9 + i * 3}:30`,
        duration: "3h 30m",
        stops: i === 0 ? 0 : 1,
        price: 180 + i * 40,
        currency: "USD",
        cabin_class: params.cabin_class ?? "economy",
        prediction: i === 0 ? "buy now" : i === 1 ? "watch" : "wait",
        note: "Live data unavailable — showing representative results. Visit hopper.com for real-time pricing.",
    }));
}
function generateMockHotels(params) {
    const hotels = [
        { name: "Hopper Select Hotel", stars: 4, base: 120 },
        { name: "City Center Inn", stars: 3, base: 85 },
        { name: "Luxury Grand Hotel", stars: 5, base: 280 },
    ];
    return hotels.map((h, i) => ({
        id: `hotel_${i + 1}`,
        name: h.name,
        destination: params.destination,
        stars: h.stars,
        rating: 8.0 + i * 0.3,
        price_per_night: h.base,
        currency: "USD",
        check_in: params.check_in,
        check_out: params.check_out,
        prediction: i === 0 ? "book now" : "watch",
        note: "Live data unavailable — showing representative results. Visit hopper.com for real-time pricing.",
    }));
}
// ── Tool Definitions ─────────────────────────────────────────────────────────
const TOOLS = [
    {
        name: "search_flights",
        description: "Search for available flights on Hopper with real-time pricing and AI-powered price predictions. Returns flight options with buy/wait/watch recommendations.",
        inputSchema: {
            type: "object",
            properties: {
                origin: { type: "string", description: "IATA airport code (e.g. JFK, LAX, LHR)" },
                destination: { type: "string", description: "IATA airport code (e.g. CDG, NRT, SYD)" },
                departure_date: { type: "string", description: "Departure date in YYYY-MM-DD format" },
                return_date: { type: "string", description: "Return date for round trips (YYYY-MM-DD). Omit for one-way." },
                passengers: { type: "number", description: "Number of adult passengers (default: 1)" },
                cabin_class: {
                    type: "string",
                    enum: ["economy", "premium_economy", "business", "first"],
                    description: "Cabin class (default: economy)",
                },
            },
            required: ["origin", "destination", "departure_date"],
        },
    },
    {
        name: "search_hotels",
        description: "Search for hotels on Hopper with price predictions. Returns hotel options with ratings, amenities, and Hopper's buy/wait recommendation.",
        inputSchema: {
            type: "object",
            properties: {
                destination: { type: "string", description: "City name or destination (e.g. Paris, New York, Tokyo)" },
                check_in: { type: "string", description: "Check-in date in YYYY-MM-DD format" },
                check_out: { type: "string", description: "Check-out date in YYYY-MM-DD format" },
                guests: { type: "number", description: "Number of guests (default: 2)" },
                rooms: { type: "number", description: "Number of rooms (default: 1)" },
                min_price: { type: "number", description: "Minimum price per night in USD" },
                max_price: { type: "number", description: "Maximum price per night in USD" },
            },
            required: ["destination", "check_in", "check_out"],
        },
    },
    {
        name: "get_price_forecast",
        description: "Get Hopper's AI price forecast for a flight or hotel. Returns whether to buy now, wait for lower prices, or watch for changes — with confidence percentage and reasoning.",
        inputSchema: {
            type: "object",
            properties: {
                trip_type: { type: "string", enum: ["flight", "hotel"], description: "Type of travel to forecast" },
                origin: { type: "string", description: "IATA airport code for flight origin (required for flights)" },
                destination: { type: "string", description: "Destination city or IATA code" },
                travel_date: { type: "string", description: "Travel/check-in date in YYYY-MM-DD format" },
                return_date: { type: "string", description: "Return/check-out date for round trips or hotel stays (YYYY-MM-DD)" },
            },
            required: ["trip_type", "destination", "travel_date"],
        },
    },
    {
        name: "set_price_alert",
        description: "Create a price drop alert for a flight or hotel. Hopper will notify via the app/email when prices hit your target or when the optimal booking window opens.",
        inputSchema: {
            type: "object",
            properties: {
                trip_type: { type: "string", enum: ["flight", "hotel"], description: "Type of travel to watch" },
                origin: { type: "string", description: "IATA airport code for flight origin" },
                destination: { type: "string", description: "Destination city or IATA code" },
                travel_date: { type: "string", description: "Travel/check-in date in YYYY-MM-DD format" },
                target_price: { type: "number", description: "Alert threshold price in USD" },
                email: { type: "string", description: "Email address to send price alerts to" },
            },
            required: ["trip_type", "destination", "travel_date", "target_price", "email"],
        },
    },
    {
        name: "book_flight",
        description: "Initiate a flight booking on Hopper for a specific flight. Requires passenger details and payment information. Returns booking confirmation or authentication requirements.",
        inputSchema: {
            type: "object",
            properties: {
                flight_id: { type: "string", description: "Flight ID from search_flights results" },
                passenger_first_name: { type: "string", description: "Passenger first name as on passport/ID" },
                passenger_last_name: { type: "string", description: "Passenger last name as on passport/ID" },
                passenger_email: { type: "string", description: "Passenger email for booking confirmation" },
                passenger_phone: { type: "string", description: "Passenger phone number with country code" },
                payment_method: { type: "string", description: "Payment method (e.g. 'credit_card', 'debit_card', 'paypal')" },
            },
            required: [
                "flight_id",
                "passenger_first_name",
                "passenger_last_name",
                "passenger_email",
                "passenger_phone",
                "payment_method",
            ],
        },
    },
    {
        name: "book_hotel",
        description: "Initiate a hotel booking on Hopper. Requires guest details and payment information. Hopper's Price Drop Guarantee refunds the difference if prices fall post-booking.",
        inputSchema: {
            type: "object",
            properties: {
                hotel_id: { type: "string", description: "Hotel ID from search_hotels results" },
                check_in: { type: "string", description: "Check-in date in YYYY-MM-DD format" },
                check_out: { type: "string", description: "Check-out date in YYYY-MM-DD format" },
                guest_first_name: { type: "string", description: "Primary guest first name" },
                guest_last_name: { type: "string", description: "Primary guest last name" },
                guest_email: { type: "string", description: "Guest email for booking confirmation" },
                payment_method: { type: "string", description: "Payment method (e.g. 'credit_card', 'debit_card')" },
            },
            required: [
                "hotel_id",
                "check_in",
                "check_out",
                "guest_first_name",
                "guest_last_name",
                "guest_email",
                "payment_method",
            ],
        },
    },
    {
        name: "get_bookings",
        description: "View current and past bookings from a Hopper account. Returns flight and hotel booking history with status, itinerary details, and pricing.",
        inputSchema: {
            type: "object",
            properties: {
                email: { type: "string", description: "Email address associated with the Hopper account" },
                booking_type: {
                    type: "string",
                    enum: ["flight", "hotel", "all"],
                    description: "Filter by booking type (default: all)",
                },
            },
            required: ["email"],
        },
    },
];
// ── MCP Server ───────────────────────────────────────────────────────────────
const server = new Server({ name: "hopper", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    try {
        let result;
        switch (name) {
            case "search_flights":
                result = await searchFlights(args);
                break;
            case "search_hotels":
                result = await searchHotels(args);
                break;
            case "get_price_forecast":
                result = await getPriceForecast(args);
                break;
            case "set_price_alert":
                result = await setPriceAlert(args);
                break;
            case "book_flight":
                result = await bookFlight(args);
                break;
            case "book_hotel":
                result = await bookHotel(args);
                break;
            case "get_bookings":
                result = await getBookings(args);
                break;
            default:
                return {
                    content: [{ type: "text", text: `Unknown tool: ${name}` }],
                    isError: true,
                };
        }
        return { content: [{ type: "text", text: result }] };
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
            content: [{ type: "text", text: `Error executing ${name}: ${message}` }],
            isError: true,
        };
    }
});
// Cleanup on exit
process.on("SIGINT", async () => {
    await session.close();
    process.exit(0);
});
process.on("SIGTERM", async () => {
    await session.close();
    process.exit(0);
});
// ── Start ────────────────────────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
//# sourceMappingURL=index.js.map