// Emoji offered by the ":name" picker. Names follow the common shortcodes
// (the ones chat apps and mail clients use), with extra search words after
// the first name. One line per emoji: the character, then its names.
const EMOJI_SOURCE = `
😀 grinning smile happy
😃 smiley happy joy
😄 smile happy joy laugh
😁 grin happy teeth
😆 laughing satisfied laugh
😅 sweat_smile relief nervous
🤣 rofl rolling_on_the_floor_laughing laugh
😂 joy tears laugh crying_laughing
🙂 slightly_smiling_face smile
🙃 upside_down_face silly
😉 wink
😊 blush smile happy
😇 innocent halo angel
🥰 smiling_face_with_hearts love adore
😍 heart_eyes love crush
🤩 star_struck excited wow
😘 kissing_heart kiss
😗 kissing kiss
😚 kissing_closed_eyes kiss
😙 kissing_smiling_eyes kiss
🥲 smiling_face_with_tear grateful
😋 yum delicious tasty
😛 stuck_out_tongue tongue
😜 stuck_out_tongue_winking_eye crazy wink
🤪 zany_face crazy goofy
😝 stuck_out_tongue_closed_eyes tongue
🤑 money_mouth_face rich money
🤗 hugs hug hugging
🤭 hand_over_mouth oops giggle
🤫 shushing_face quiet secret
🤔 thinking hmm think
🤐 zipper_mouth_face secret
🤨 raised_eyebrow skeptical
😐 neutral_face meh
😑 expressionless blank
😶 no_mouth silent
😏 smirk smug
😒 unamused bored
🙄 roll_eyes eyeroll
😬 grimacing awkward
🤥 lying_face liar
😌 relieved calm
😔 pensive sad
😪 sleepy tired
🤤 drooling_face drool
😴 sleeping zzz tired
😷 mask sick ill
🤒 face_with_thermometer sick fever
🤕 face_with_head_bandage hurt
🤢 nauseated_face sick
🤮 vomiting sick
🤧 sneezing_face sneeze cold
🥵 hot_face hot heat
🥶 cold_face cold freezing
🥴 woozy_face dizzy drunk
😵 dizzy_face dizzy
🤯 exploding_head mind_blown shocked
🤠 cowboy_hat_face cowboy
🥳 partying_face party celebrate birthday
😎 sunglasses cool
🤓 nerd_face nerd geek
🧐 monocle_face inspect
😕 confused
😟 worried concerned
🙁 slightly_frowning_face sad
☹️ frowning_face sad
😮 open_mouth surprised wow
😯 hushed surprised
😲 astonished shocked
😳 flushed embarrassed
🥺 pleading_face please puppy_eyes
😦 frowning
😧 anguished
😨 fearful scared
😰 cold_sweat anxious
😥 disappointed_relieved phew
😢 cry sad tear
😭 sob crying sad
😱 scream horror shocked
😖 confounded
😣 persevere struggle
😞 disappointed sad
😓 sweat
😩 weary tired
😫 tired_face exhausted
🥱 yawning_face yawn bored
😤 triumph huff
😡 rage angry mad
😠 angry mad
🤬 cursing_face swearing
😈 smiling_imp devil
👿 imp devil angry
💀 skull dead
☠️ skull_and_crossbones danger
💩 poop hankey
🤡 clown_face clown
👻 ghost boo
👽 alien
🤖 robot bot
😺 smiley_cat cat
😸 smile_cat cat
😹 joy_cat cat
😻 heart_eyes_cat cat
🙈 see_no_evil monkey
🙉 hear_no_evil monkey
🙊 speak_no_evil monkey
💋 kiss lips
💌 love_letter
💘 cupid love
💝 gift_heart love
💖 sparkling_heart love
💗 heartpulse love
💓 heartbeat love
💞 revolving_hearts love
💕 two_hearts love
💟 heart_decoration
❣️ heavy_heart_exclamation
💔 broken_heart heartbreak
❤️ heart red_heart love
🧡 orange_heart
💛 yellow_heart
💚 green_heart
💙 blue_heart
💜 purple_heart
🤎 brown_heart
🖤 black_heart
🤍 white_heart
💯 100 hundred perfect
💢 anger
💥 boom collision explosion
💫 dizzy stars
💦 sweat_drops water
💨 dash wind fast
💬 speech_balloon comment chat
💭 thought_balloon thinking
💤 zzz sleep
👋 wave hello hi bye
🤚 raised_back_of_hand
✋ hand raised_hand high_five stop
🖖 vulcan_salute spock
👌 ok_hand okay perfect
🤌 pinched_fingers
🤏 pinching_hand small
✌️ v victory peace
🤞 crossed_fingers luck hope
🤟 love_you_gesture
🤘 metal rock
🤙 call_me_hand
👈 point_left
👉 point_right
👆 point_up_2 point_up
👇 point_down
☝️ point_up
👍 thumbsup +1 like yes approve
👎 thumbsdown -1 dislike no
✊ fist raised_fist
👊 punch fist_bump
🤛 fist_left
🤜 fist_right
👏 clap applause bravo
🙌 raised_hands hooray celebrate
👐 open_hands
🤲 palms_up_together
🤝 handshake deal agreement
🙏 pray please thanks thank_you
✍️ writing_hand write
💅 nail_care
💪 muscle strong flex
🧠 brain smart
👀 eyes look see
👁️ eye
👅 tongue
👄 lips mouth
👶 baby
🧒 child kid
👦 boy
👧 girl
🧑 adult person
👨 man
👩 woman
🧓 older_adult
👴 older_man
👵 older_woman
🙋 raising_hand question
🙇 bow sorry
🤦 facepalm
🤷 shrug dunno
👮 police_officer cop
🕵️ detective
💂 guard
👷 construction_worker
🤴 prince
👸 princess
🧙 mage wizard
🧚 fairy
🧛 vampire
🧜 merperson mermaid
🧝 elf
🧞 genie
🧟 zombie
💆 massage
💇 haircut
🚶 walking walk
🏃 runner running run
💃 dancer dance
🕺 man_dancing dance
👯 dancers
🧘 lotus_position yoga meditate
🛀 bath
🛌 sleeping_bed
👪 family
👫 couple
💏 couplekiss
💑 couple_with_heart
🗣️ speaking_head
👤 bust_in_silhouette user
👥 busts_in_silhouette users team
🐶 dog puppy
🐱 cat kitten
🐭 mouse
🐹 hamster
🐰 rabbit bunny
🦊 fox_face fox
🐻 bear
🐼 panda_face panda
🐨 koala
🐯 tiger
🦁 lion
🐮 cow
🐷 pig
🐸 frog
🐵 monkey_face monkey
🐔 chicken
🐧 penguin
🐦 bird
🐤 baby_chick chick
🦆 duck
🦅 eagle
🦉 owl
🦇 bat
🐺 wolf
🐗 boar
🐴 horse
🦄 unicorn
🐝 bee honeybee
🐛 bug
🦋 butterfly
🐌 snail slow
🐞 lady_beetle ladybug
🐜 ant
🕷️ spider
🐢 turtle slow
🐍 snake
🦖 t-rex dinosaur
🦕 sauropod dinosaur
🐙 octopus
🦑 squid
🦀 crab
🐠 tropical_fish fish
🐟 fish
🐬 dolphin
🐳 whale
🦈 shark
🐊 crocodile
🐘 elephant
🦒 giraffe
🐪 camel
🐑 sheep
🐐 goat
🐈 cat2
🐕 dog2
🐾 paw_prints
🌵 cactus
🎄 christmas_tree xmas
🌲 evergreen_tree tree
🌳 deciduous_tree tree
🌴 palm_tree
🌱 seedling plant grow
🌿 herb
🍀 four_leaf_clover luck
🍁 maple_leaf autumn
🍂 fallen_leaf autumn
🍃 leaves
💐 bouquet flowers
🌷 tulip flower
🌹 rose flower
🥀 wilted_flower
🌺 hibiscus flower
🌸 cherry_blossom flower
🌼 blossom flower
🌻 sunflower flower
🌞 sun_with_face sunny
🌝 full_moon_with_face
🌛 first_quarter_moon_with_face
🌙 crescent_moon moon night
🌎 earth_americas globe world
🌍 earth_africa globe world
🌏 earth_asia globe world
🪐 ringed_planet planet
💫 dizzy
⭐ star
🌟 star2 glowing_star
✨ sparkles shiny new
⚡ zap lightning electric
🔥 fire hot lit flame
🌈 rainbow
☀️ sunny sun weather
⛅ partly_sunny cloudy
☁️ cloud
🌧️ cloud_with_rain rain
⛈️ cloud_with_lightning_and_rain storm
❄️ snowflake snow cold
☃️ snowman_with_snow snowman
⛄ snowman
🌊 ocean wave water
💧 droplet water
☔ umbrella rain
🍏 green_apple apple
🍎 apple red_apple
🍐 pear
🍊 tangerine orange
🍋 lemon
🍌 banana
🍉 watermelon
🍇 grapes
🍓 strawberry
🍒 cherries
🍑 peach
🥭 mango
🍍 pineapple
🥥 coconut
🥝 kiwi_fruit kiwi
🍅 tomato
🍆 eggplant aubergine
🥑 avocado
🥦 broccoli
🥕 carrot
🌽 corn
🌶️ hot_pepper chili spicy
🥔 potato
🥐 croissant
🍞 bread
🥖 baguette_bread
🧀 cheese
🥚 egg
🍳 fried_egg cooking breakfast
🥞 pancakes breakfast
🥓 bacon
🍗 poultry_leg chicken
🍖 meat_on_bone meat
🌭 hotdog
🍔 hamburger burger
🍟 fries
🍕 pizza
🥪 sandwich
🌮 taco
🌯 burrito
🥗 green_salad salad
🍝 spaghetti pasta
🍜 ramen noodles
🍲 stew
🍣 sushi
🍱 bento
🍤 fried_shrimp shrimp
🍚 rice
🍦 icecream ice_cream
🍩 doughnut donut
🍪 cookie
🎂 birthday cake
🍰 cake shortcake
🧁 cupcake
🍫 chocolate_bar chocolate
🍬 candy sweet
🍭 lollipop
🍯 honey_pot honey
☕ coffee tea hot_beverage
🍵 tea
🧃 beverage_box juice
🥤 cup_with_straw soda
🍺 beer
🍻 beers cheers
🥂 clinking_glasses champagne cheers toast
🍷 wine_glass wine
🥃 tumbler_glass whisky
🍸 cocktail
🍹 tropical_drink
🍾 champagne bottle celebrate
🍽️ plate_with_cutlery dinner
🍴 fork_and_knife food
⚽ soccer football
🏀 basketball
🏈 football american_football
⚾ baseball
🎾 tennis
🏐 volleyball
🏉 rugby_football rugby
🎱 8ball pool billiards
🏓 ping_pong table_tennis
🏸 badminton
🥅 goal_net
⛳ golf
🏹 bow_and_arrow archery
🎣 fishing_pole_and_fish fishing
🥊 boxing_glove boxing
🥋 martial_arts_uniform
⛸️ ice_skate skating
🎿 ski skiing
🏂 snowboarder
🏋️ weight_lifting gym
🚴 bicyclist cycling bike
🏆 trophy win award winner
🥇 1st_place_medal gold first
🥈 2nd_place_medal silver second
🥉 3rd_place_medal bronze third
🏅 medal_sports medal
🎖️ medal_military
🎗️ reminder_ribbon
🎫 ticket
🎟️ tickets admission
🎪 circus_tent circus
🎭 performing_arts theatre theater
🎨 art palette paint
🎬 clapper movie film
🎤 microphone sing karaoke
🎧 headphones music
🎼 musical_score music
🎹 musical_keyboard piano
🥁 drum
🎷 saxophone
🎺 trumpet
🎸 guitar
🎻 violin
🎲 game_die dice
♟️ chess_pawn chess
🎯 dart target bullseye goal
🎳 bowling
🎮 video_game gaming controller
🧩 jigsaw puzzle
🚗 car red_car automobile
🚕 taxi
🚙 blue_car suv
🚌 bus
🚎 trolleybus
🏎️ racing_car
🚓 police_car
🚑 ambulance
🚒 fire_engine
🚚 truck delivery
🚜 tractor
🛴 kick_scooter scooter
🚲 bike bicycle
🛵 motor_scooter
🏍️ motorcycle
🚨 rotating_light alert siren urgent
🚦 vertical_traffic_light traffic_light
🚧 construction work_in_progress wip
⚓ anchor
⛵ boat sailboat
🚤 speedboat
🛳️ passenger_ship cruise
🚢 ship
✈️ airplane plane flight travel
🛫 flight_departure takeoff
🛬 flight_arrival landing
🚁 helicopter
🚀 rocket launch ship_it
🛸 flying_saucer ufo
🚂 steam_locomotive train
🚆 train2 train
🚇 metro subway
🚉 station
🗺️ world_map map
🗽 statue_of_liberty
🗼 tokyo_tower
🏰 european_castle castle
🏟️ stadium
🏖️ beach_umbrella beach holiday
🏝️ desert_island island
⛰️ mountain
🏔️ mountain_snow
🏕️ camping
🏠 house home
🏡 house_with_garden home
🏢 office building work
🏥 hospital
🏦 bank
🏨 hotel
🏪 convenience_store shop
🏫 school
⛪ church
🕌 mosque
🗻 mount_fuji
🌅 sunrise
🌄 sunrise_over_mountains
🌃 night_with_stars
🌆 city_sunset
🌉 bridge_at_night
⌚ watch time
📱 iphone phone mobile smartphone
💻 computer laptop
⌨️ keyboard
🖥️ desktop_computer desktop
🖨️ printer
🖱️ computer_mouse
💽 minidisc
💾 floppy_disk save
💿 cd disc
📷 camera photo
📸 camera_flash photo
📹 video_camera
🎥 movie_camera film
📞 telephone_receiver phone call
☎️ phone telephone
📟 pager
📠 fax
📺 tv television
📻 radio
⏰ alarm_clock alarm
⏳ hourglass_flowing_sand waiting
⌛ hourglass time
📡 satellite antenna
🔋 battery
🔌 electric_plug plug
💡 bulb idea light
🔦 flashlight torch
🕯️ candle
🧯 fire_extinguisher
💸 money_with_wings spend
💵 dollar money cash
💶 euro money
💷 pound money
💴 yen money
💰 moneybag money bag
💳 credit_card card payment
💎 gem diamond jewel
⚖️ balance_scale scale law justice
🧰 toolbox tools
🔧 wrench tool fix
🔨 hammer tool
⚒️ hammer_and_pick
🛠️ hammer_and_wrench tools
⛏️ pick
🔩 nut_and_bolt
⚙️ gear settings cog
🧱 bricks
⛓️ chains
🧲 magnet
🔫 gun water_pistol
💣 bomb
🔪 hocho knife
🗡️ dagger
⚔️ crossed_swords
🛡️ shield
🔮 crystal_ball fortune
🧿 nazar_amulet
💈 barber
⚗️ alembic chemistry
🔭 telescope
🔬 microscope science
🩹 adhesive_bandage plaster
💊 pill medicine
💉 syringe vaccine
🩺 stethoscope doctor
🚪 door
🛏️ bed
🛋️ couch_and_lamp sofa
🚽 toilet
🚿 shower
🛁 bathtub bath
🧴 lotion_bottle
🧹 broom clean
🧺 basket laundry
🧻 roll_of_paper toilet_paper
🧼 soap
🧽 sponge
🛒 shopping_cart shopping trolley
🚬 smoking cigarette
🎁 gift present
🎈 balloon party
🎏 flags
🎀 ribbon
🎊 confetti_ball party
🎉 tada party hooray celebrate congratulations
🎎 dolls
🏮 izakaya_lantern lantern
🎐 wind_chime
🧧 red_envelope
✉️ envelope email letter
📩 envelope_with_arrow email
📨 incoming_envelope email
📧 e-mail email
💌 love_letter
📥 inbox_tray inbox
📤 outbox_tray outbox
📦 package box parcel delivery
🏷️ label tag
📪 mailbox_closed
📫 mailbox
📬 mailbox_with_mail
📭 mailbox_with_no_mail
📮 postbox
📜 scroll
📃 page_with_curl document
📄 page_facing_up document page
📑 bookmark_tabs
📊 bar_chart chart stats graph
📈 chart_with_upwards_trend growth up increase
📉 chart_with_downwards_trend down decrease
🗒️ spiral_notepad notes
🗓️ spiral_calendar calendar
📆 calendar date
📅 date calendar
🗑️ wastebasket trash bin delete
📇 card_index
🗃️ card_file_box
🗳️ ballot_box vote
🗄️ file_cabinet
📋 clipboard
📁 file_folder folder
📂 open_file_folder folder
🗂️ card_index_dividers
🗞️ newspaper_roll
📰 newspaper news
📓 notebook
📔 notebook_with_decorative_cover
📒 ledger
📕 closed_book book
📗 green_book book
📘 blue_book book
📙 orange_book book
📚 books library
📖 book open_book read
🔖 bookmark
🔗 link chain url
📎 paperclip attachment
🖇️ paperclips
📐 triangular_ruler
📏 straight_ruler ruler
📌 pushpin pin
📍 round_pushpin pin location
✂️ scissors cut
🖊️ pen
🖋️ fountain_pen
✒️ black_nib
🖌️ paintbrush
🖍️ crayon
📝 memo pencil note write
✏️ pencil2 pencil
🔍 mag search zoom
🔎 mag_right search
🔏 lock_with_ink_pen
🔐 closed_lock_with_key secure
🔒 lock locked private
🔓 unlock unlocked
🔑 key password
🗝️ old_key
🔔 bell notification
🔕 no_bell mute
📣 mega megaphone announcement
📢 loudspeaker announcement
🏁 checkered_flag finish race
🚩 triangular_flag_on_post red_flag flag
🎌 crossed_flags
🏴 black_flag
🏳️ white_flag surrender
🏳️‍🌈 rainbow_flag pride
✅ white_check_mark check done yes tick
☑️ ballot_box_with_check check
✔️ heavy_check_mark check tick
❌ x cross no wrong
❎ negative_squared_cross_mark
➕ heavy_plus_sign plus add
➖ heavy_minus_sign minus
➗ heavy_division_sign divide
✖️ heavy_multiplication_x multiply
❓ question
❔ grey_question
❗ exclamation heavy_exclamation_mark important
❕ grey_exclamation
‼️ bangbang
⁉️ interrobang
⚠️ warning caution alert
⛔ no_entry
🚫 no_entry_sign forbidden prohibited
🔞 underage
♻️ recycle
🆗 ok
🆕 new
🆓 free
🆒 cool
🆙 up
🔝 top
🔜 soon
🔙 back
🔛 on
🔚 end
⏩ fast_forward
⏪ rewind
▶️ arrow_forward play
⏸️ pause_button pause
⏹️ stop_button stop
⏺️ record_button record
⬆️ arrow_up up
⬇️ arrow_down down
⬅️ arrow_left left
➡️ arrow_right right
↗️ arrow_upper_right
↘️ arrow_lower_right
↙️ arrow_lower_left
↖️ arrow_upper_left
↩️ leftwards_arrow_with_hook return
↪️ arrow_right_hook
🔄 arrows_counterclockwise refresh sync
🔃 arrows_clockwise reload
🔀 twisted_rightwards_arrows shuffle
🔁 repeat loop
ℹ️ information_source info
🔴 red_circle red
🟠 orange_circle orange
🟡 yellow_circle yellow
🟢 green_circle green
🔵 large_blue_circle blue
🟣 purple_circle purple
⚫ black_circle
⚪ white_circle
🟥 red_square
🟩 green_square
🟦 blue_square
⬛ black_large_square
⬜ white_large_square
🔶 large_orange_diamond
🔷 large_blue_diamond
🔺 small_red_triangle
🔻 small_red_triangle_down
💠 diamond_shape_with_a_dot_inside
🔘 radio_button
🕐 clock1 one_oclock
🕑 clock2
🕒 clock3
🕓 clock4
🕔 clock5
🕕 clock6
🕖 clock7
🕗 clock8
🕘 clock9
🕙 clock10
🕚 clock11
🕛 clock12 noon midnight
©️ copyright
®️ registered
™️ tm trademark
#️⃣ hash number_sign
0️⃣ zero
1️⃣ one
2️⃣ two
3️⃣ three
4️⃣ four
5️⃣ five
6️⃣ six
7️⃣ seven
8️⃣ eight
9️⃣ nine
🔟 keycap_ten ten
🇪🇺 eu european_union
🇺🇳 united_nations
🇬🇧 gb uk united_kingdom
🇺🇸 us usa united_states
🇩🇪 de germany
🇫🇷 fr france
🇪🇸 es spain
🇮🇹 it italy
🇳🇱 nl netherlands
🇦🇹 at austria
🇨🇭 ch switzerland
🇨🇦 ca canada
🇯🇵 jp japan
🇨🇳 cn china
🇮🇳 in india
🇧🇷 br brazil
🇦🇺 au australia
`;

export type EmojiEntry = {
  char: string;
  /** The shortcode shown in the picker and matched by ":name:". */
  name: string;
  /** Other shortcodes and search words. */
  aliases: string[];
};

let parsed: EmojiEntry[] | null = null;

export function getEmojiList(): EmojiEntry[] {
  if (parsed) return parsed;
  const seen = new Set<string>();
  parsed = [];
  for (const line of EMOJI_SOURCE.split("\n")) {
    const [char, name, ...aliases] = line.trim().split(/\s+/u);
    if (!char || !name || seen.has(name)) continue;
    seen.add(name);
    parsed.push({ char, name, aliases });
  }
  return parsed;
}

/** The emoji whose shortcode or alias is exactly `name`. */
export function findEmojiByName(name: string): EmojiEntry | null {
  const wanted = name.toLowerCase();
  const list = getEmojiList();
  return (
    list.find((entry) => entry.name === wanted) ??
    list.find((entry) => entry.aliases.includes(wanted)) ??
    null
  );
}

/**
 * Emoji matching a typed name, best first: an exact shortcode, then
 * shortcodes that start with the query, then any name with a word that does,
 * then names that merely contain it.
 */
export function searchEmoji(query: string, limit = 8): EmojiEntry[] {
  const wanted = query.toLowerCase();
  if (!wanted) return [];
  const ranked: { entry: EmojiEntry; rank: number; index: number }[] = [];
  getEmojiList().forEach((entry, index) => {
    const rank = rankEmoji(entry, wanted);
    if (rank !== null) ranked.push({ entry, rank, index });
  });
  return ranked
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, limit)
    .map(({ entry }) => entry);
}

function rankEmoji(entry: EmojiEntry, query: string): number | null {
  if (entry.name === query) return 0;
  if (entry.aliases.includes(query)) return 1;
  if (entry.name.startsWith(query)) return 2;
  if (entry.aliases.some((alias) => alias.startsWith(query))) return 3;
  const words = [entry.name, ...entry.aliases].flatMap((name) =>
    name.split(/[_-]/u),
  );
  if (words.some((word) => word.startsWith(query))) return 4;
  if ([entry.name, ...entry.aliases].some((name) => name.includes(query)))
    return 5;
  return null;
}
