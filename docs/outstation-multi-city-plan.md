# Outstation Multi-City Trip: poora flow (plan)

**Kiske liye:** Flutter developer (rider app aur driver app)
**Status:** yeh sirf plan hai, **abhi bana nahi hai**. Isme likhe naye field aur API ke naam prastaav hain. Backend ban jaane ke baad final naam alag document mein milenge, tab tak inhe code mein na jodein.

---

## 1. Feature kya hai

Rider ek hi booking mein, ek hi gaadi aur ek hi driver ke saath kai sheher ghoom sake.

- Aaj: Indore → Ujjain
- Chahiye: Indore → Ujjain → Bhopal, aur beech mein aur bhi sheher

**Zaroori shabd**

| Shabd | Matlab |
|---|---|
| Pickup | Jahan se trip shuru hoti hai (Indore) |
| Stop | Beech ka sheher, jahan rukna hai (Ujjain) |
| Drop | Aakhri sheher (Bhopal) |
| Leg | Do jagah ke beech ka hissa (Indore → Ujjain ek leg hai) |

---

## 2. Aaj kya bana hai aur kya nahi

| Cheez | Aaj ki haalat |
|---|---|
| Outstation one way (ek sheher se doosre) | Bana hai |
| Round trip, aur kai din tak gaadi rakhna | Bana hai |
| Booking se pehle online advance | Bana hai |
| Toll apne aap jodna | Bana hai |
| **Outstation mein beech ke sheher** | **Nahi bana.** Booking mein sirf pickup aur drop save hote hain |
| Map par beech ke point wali route line | Server ki route API (`GET /users/route`, `waypoints`) 8 point tak leti hai |
| Beech ke sheher ka kiraya | Nahi bana |
| Driver ko stops dikhana | Nahi bana |

Aaj outstation ka kiraya **sheher ke hisaab se fixed** hai. Admin har jodi (jaise Indore → Bhopal) aur har gaadi ka ek daam rakhta hai. Isliye beech mein sheher jodne par daam kaise badhega, yeh naya niyam banana padega (section 5).

---

## 3. Kaunsa tareeka rakhein

| Tareeka | Kaisa rahega |
|---|---|
| **A. Ek booking, usme stops ki list** | **Yahi rakhna hai.** Ek driver, ek OTP, ek advance, ek bill. Aaj ka flow bhi nahi tootta |
| B. Har leg ki alag booking | Nahi. Har sheher par naya driver, naya OTP aur naya payment lagega, aur beech mein driver na mile to rider phans jayega |
| C. Admin ke bane-banaye tour (jaise "Ujjain + Omkareshwar darshan", fixed daam) | Baad mein A ke upar joda ja sakta hai |

---

## 4. Rider app ka flow

**Step 1: Kahan jaana hai**
- Pickup aur aakhri sheher aaj ki tarah chuno.
- Dono ke beech naya button: **"+ Sheher jodein"**.
- Har stop ko hataya ja sake aur upar-neeche karke kram badla ja sake.
- Rider ne jo kram rakha hai wahi rahega. App khud kram na badle.
- Shuruaat mein zyada se zyada **4 stops**.

**Step 2: Trip ka type**
- **One Way:** trip aakhri sheher par khatam.
- **Round Trip:** aakhri sheher se wapas pickup tak. Kitne din, yeh aaj wale stepper se.
- Pickup sheher ko aakhri stop ki tarah dobara jodne ki zaroorat nahi, uske liye Round Trip hai.

**Step 3: Route dekhna**
- Map par poori line aur number wale pin: 1 Ujjain, 2 Bhopal.
- Neeche kul km, kul samay aur har leg ke km.

**Step 4: Gaadi aur kiraya**
- Har gaadi ke saath **poori trip ka daam**, jo server se aayega.
- "Kiraya kaise bana" kholne par: mool kiraya, extra km, extra din, toll, kul.
- Sheher, kram, din ya trip type badle to **daam dobara mangwana zaroori** hai.

**Step 5: Exact address**
- Pickup aur drop ka exact address zaroori.
- Stop ke liye sheher kaafi hai, exact jagah (jaise Mahakal Mandir) optional.

**Step 6: Advance aur booking**
- Aaj jaisa hi: advance quote → Razorpay → verify → booking.
- Advance **poore multi-city kiraye** par lagega.
- Quote, order aur booking, teeno mein **ek jaisi stops list** jaani chahiye. Alag hui to booking ruk jayegi.

**Step 7: Trip ke dauraan**
- Stops ki timeline: ho gaya / abhi yahan / aage.
- "Agla sheher: Bhopal, itne km, itna samay".
- Har stop par pahunchne ki notification.

**Step 8: Trip ke baad**
- Bill aur history mein poora route: Indore → Ujjain → Bhopal.
- Kiraya, diya hua advance aur baaki rakam alag-alag.

---

## 5. Kiraya kaise banega (prastaav)

Admin ke har daam ke saath do cheezein pehle se maujood hain: **kitne km shaamil hain** aur **uske baad per km rate**. Aaj outstation booking mein inka istemaal nahi hota. Multi-city mein inhi se hisaab banega.

**One Way**

```
kiraya = aakhri sheher ka daam
       + (poore route ke km - shaamil km) x per km rate     (kam ho to 0)
       + toll
```

**Round Trip**

```
kiraya = aakhri sheher ka daam x 1.8
       + (aana-jaana milakar kul km - shaamil km x 2) x per km rate     (kam ho to 0)
       + (din - 1) x extra din ka daam
       + toll
```

### Udaharan
Sedan, Indore → Bhopal ka abhi ka live daam: Rs 3730, 195 km shaamil, Rs 19 per km, extra din Rs 1100, advance 20%.
Neeche ke km andaaze se hain, asli km map se aayenge.

**One Way: Indore → Ujjain → Bhopal**, maan lo kul 245 km

| Hissa | Hisaab | Rs |
|---|---|---|
| Bhopal ka daam | | 3730 |
| Extra km | (245 - 195) x 19 | 950 |
| **Kul (toll alag)** | | **4680** |
| Advance | 20% | 936 |

**Round Trip, 2 din:** Indore → Ujjain → Bhopal → Indore, maan lo kul 440 km

| Hissa | Hisaab | Rs |
|---|---|---|
| Bhopal ka daam x 1.8 | 3730 x 1.8 | 6714 |
| Extra km | (440 - 390) x 19 | 950 |
| Extra din | 1 x 1100 | 1100 |
| **Kul (toll alag)** | | **8764** |

### Kiraye ke pakke niyam
1. **Daam hamesha server banayega.** App sirf dikhayegi, khud hisaab nahi karegi.
2. **Aakhri sheher ka daam admin mein hona chahiye.** Na ho to booking nahi hogi: "Is sheher ke liye outstation abhi uplabdh nahi hai".
3. Beech ke sheher ka alag daam zaroori nahi, uska kharcha km se nikal aata hai.
4. Toll **poore route** ka lagega, sirf pickup se drop ka nahi.
5. Map se route na mile to multi-city booking nahi leni. Bina km ke daam galat banega.
6. Booking ke samay ka daam pakka rahega. Trip ke baad sirf extra din (aaj jaisa) judega.

---

## 6. Driver app ka flow

**Step 1: Offer card**
- Poora route: "Indore → Ujjain → Bhopal", "1 stop" ka chhota label, kul km, din aur kul kiraya.
- Awaaz mein bhi sheher ke naam bole jaayein.
- Driver **accept karne se pehle** saare sheher dekh sake, taaki baad mein jhagda na ho.

**Step 2: Pickup**
- Aaj jaisa: pahunchna → rider ka OTP → trip shuru. **Poori trip mein OTP ek hi baar.**

**Step 3: Har stop par**
- Navigation hamesha **agle stop** ka khule, aakhri drop ka nahi.
- Do button: **"Stop par pahunch gaya"** aur **"Agle sheher ke liye nikle"**.
- Rider kisi stop par na rukna chahe to **"Stop chhodein"**.
- Isse trip khatam nahi hoti, trip chalti rehti hai.

**Step 4: Trip khatam**
- "Trip khatam" button sirf aakhri drop par aaye. Round Trip mein pickup par wapas aane ke baad.
- Koi stop baaki ho to app pehle pooche: "1 stop baaki hai, phir bhi khatam karein?"
- Phir baaki rakam lena, aaj jaisa.

**Status ka kram**

```
accepted → arriving → OTP → started
      → stop 1 pahunche → stop 1 se nikle
      → stop 2 pahunche → stop 2 se nikle
→ arrived → payment → completed
```

Ride ka main status `started` hi rahega. Stops ki progress alag se chalegi. Isse purani app aur baaki flow nahi tootenge.

**Driver ki kamai:** commission aaj ke niyam se, toll hata kar. Extra km ka paisa kiraye ka hissa hai, isliye us par bhi commission lagega.

---

## 7. Admin panel

- Trip list aur detail mein poora route aur har stop ka samay.
- Settings: multi-city on/off, zyada se zyada kitne stops, zyada se zyada kul km.
- Outstation Pricing mein "shaamil km" aur "per km rate" sahi bhare hon. **Ab inse asli paisa banega.**
- Nayi booking ke alert card par bhi poora route.
- Fleet owner ko bhi apni trip mein yahi route dikhe.

---

## 8. App aur server ke beech kya jayega (prastaav)

**Rider app → server:** aaj ki `intercity` jaankari ke saath stops ki list, kram ke hisaab se.

| Field | Matlab |
|---|---|
| `cityName` | Sheher ka naam |
| `address` | Exact jagah (optional) |
| `lat`, `lng` | Jagah ka point (zaroori) |

Yahi list in sab mein jayegi: kiraya quote, advance quote, advance order, booking.

**Server → dono app:** wahi list, har stop ke saath:

| Field | Matlab |
|---|---|
| `order` | 1, 2, 3 |
| `status` | `pending`, `reached`, `departed`, `skipped` |
| `reachedAt`, `departedAt` | Samay |
| `legKm` | Pichhli jagah se yahan tak km |

**Naye kaam jo backend dega**

| Kaam | Kaun use karega |
|---|---|
| Poore route ka kiraya, har gaadi ke liye | Rider app |
| Stop par pahunche / nikle / chhoda | Driver app |
| Stop badalne ka live update | Dono app |

**Purani app par asar nahi:** jis booking mein stops nahi, woh bilkul aaj jaisi chalegi.

---

## 9. Khaas haalat

| Haalat | Kya hoga |
|---|---|
| Driver milne se pehle cancel | Koi charge nahi, poora advance wapas (aaj jaisa) |
| Driver milne ke baad, OTP se pehle cancel | Cancellation fee, advance wapas (aaj jaisa) |
| Rider beech ke sheher mein hi trip khatam kare | Client ko tay karna hai (section 10) |
| Rider chalti trip mein naya sheher jode | Pehle version mein nahi |
| Rider ek stop chhod de | Kiraya wahi rahega, kam nahi hoga |
| Ek hi sheher lagataar do baar | App rok de |
| Trip mein internet chala jaye | Driver app stop ka button save rakhe, net aane par bheje |
| Purani driver app ko multi-city booking mile | Use stops nahi dikhenge. Isliye **driver app pehle update ho**, uske baad rider app mein feature chalu ho |

---

## 10. Client se yeh tay karna hai

| # | Sawaal | Hamara sujhaav |
|---|---|---|
| 1 | Zyada se zyada kitne stops? | 4 |
| 2 | Beech ka sheher koi bhi ho, ya sirf admin ki list se? | Koi bhi. Sirf aakhri sheher admin ki list se |
| 3 | Har stop par kitni der rukna free? Uske baad charge? | Pehle version mein alag charge nahi, sirf din ka hisaab |
| 4 | Raat rukne par driver ka alag bhatta? | Abhi extra din ke daam mein hi shaamil |
| 5 | Beech mein trip khatam ho to paisa wapas? | Nahi, booking wala poora kiraya |
| 6 | One Way mein kai din rukna allowed? | Nahi. Kai din ke liye Round Trip |
| 7 | Chalti trip mein sheher jodna? | Doosre version mein |

Sawaal 3 se 6 ka seedha asar kiraye par hai, isliye backend banne se **pehle** inka jawab chahiye.

---

## 11. Banane ka kram

1. Client section 10 ke jawab de.
2. Backend: stops save karna, poore route ka kiraya aur toll, stop ki progress.
3. Admin panel: settings, route dikhana, daam ki jaanch.
4. **Driver app:** offer card, stop ke button, navigation. Yeh pehle live ho.
5. **Rider app:** sheher jodna, kiraya, timeline.
6. Ek asli chhoti trip par test, phir sabke liye chalu.

## 12. Flutter developer abhi kya kar sakta hai

Backend ka intezaar kiye bina yeh screens nakli data se ban sakti hain:
- Rider: sheher jodne, hatane aur kram badalne wali screen, map par number wale pin, trip timeline.
- Driver: offer card par poora route, stops ki list aur stop ke button.

Kiraye ka hisaab app mein **na** likhein, woh server se aayega.
